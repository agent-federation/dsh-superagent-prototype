/**
 * G-spike (#221): run one host-owned review through the PR-Agent adapter and export a verifiable chain.
 *
 * The chain is: signed delegation -> the job the host built -> the raw engine output -> the normalized result -> the
 * stored review record. The verifier reads only the bundle. This is a local feasibility spike, not production wiring.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { createPrAgentReviewEngine } from '../../src/review/engines/pr-agent.ts'
import type { ReviewJob, ReviewResult } from '../../src/review/contracts.ts'
import type { ReviewCommands } from '../../src/review/evidence.ts'
import { KV } from '../../src/kv.ts'
import { recordKey, resultOf, type ReviewKeyFamily, type ReviewRecord } from '../../src/review/records.ts'
import { REVIEW_BUDGET, ReviewService, changedPaths, type ReviewEngineConfig, type ReviewServiceHost } from '../../src/review/service.ts'
import type { ReviewView } from '../../src/review/view.ts'
import { createDelegationKeys, signDelegation, type ReviewDelegationPayload, type SignedDelegation } from './delegation.ts'
import { verifyReviewBundle, type ReviewEvidenceBundle } from './verify.ts'
import { budgetedEngine } from './budget.ts'
import { denialOf, type ReviewDenial } from './denial.ts'

/** What one spike run produced, for the test and for the command-line report. */
export interface GSpikeResult {
  root: string
  outDir: string
  bundle: ReviewEvidenceBundle
  verdict: ReturnType<typeof verifyReviewBundle>
  envCapture: Record<string, unknown>
  diff: string
  baseSha: string
  headSha: string
}

/** A refusal that the host captured instead of throwing away: the denial is the result of this run. */
export interface GSpikeDenialResult {
  root: string
  outDir: string
  denial: ReviewDenial
}

/** One spike attempt: a review bundle, or an attributable denial. */
export type GSpikeOutcome = GSpikeResult | GSpikeDenialResult

/** Options a test can pin; the CLI uses the defaults. */
export interface GSpikeOptions {
  outDir?: string
  now?: string
  /** The fake executable and captured fixture; defaults are resolved from the current working directory. */
  fakeBin?: string
  fixture?: string
  /** The fake engine variant: `outside` produces a finding outside the diff; `overbudget` reports too many tokens. */
  fixtureVariant?: string
}

const sha256 = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`
const repository = 'acme/widgets'
const prNumber = 42
const baseFile = 'export const add = (a, b) => a + b\n'
const headFile = 'export const add = (a, b) => a / b\n'
const FAKE_MODEL_KEY = 'spike-fake-key-not-a-secret'
/** The child gets fixed, unwriteable system directories; the node binary is passed as an absolute command instead. */
export const CHILD_PATH = '/usr/local/bin:/usr/bin:/bin'
const PROTOTYPE: ReviewDelegationPayload['prototype'] = {
  name: 'review-micro-agent-g-spike',
  contract: 'review.delegation/0',
  status: 'draft',
  note: 'Draft envelope around the review contract; not a federation authority format, not UIA-CORE-003, and its canonical form is not frozen.',
}
const ISSUER = { id: 'session:orchestrator-g-spike', kind: 'session' } as const
const REQUESTER = { sessionId: 'orchestrator-g-spike' } as const

/** The absolute git binary and a fixed environment; git is never resolved through an inherited PATH. */
const GIT = '/usr/bin/git'
function gitEnvironment(): Record<string, string> {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C',
    ...process.env.HOME === undefined ? {} : { HOME: process.env.HOME },
    // Fixed timestamps make the spike's two commit SHAs reproducible across runs; the review's own clock is separate.
    GIT_AUTHOR_DATE: '2026-12-24T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-24T00:00:00Z' }
}

function git(cwd: string, args: string[]): string {
  return execFileSync(GIT, ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnvironment() }).trim()
}

/** The branch, commit and clean/dirty state the evidence was produced from. */
function sourceOf(): { branch: string; commit: string; dirty: boolean } {
  try {
    return {
      branch: git(process.cwd(), ['rev-parse', '--abbrev-ref', 'HEAD']),
      commit: git(process.cwd(), ['rev-parse', 'HEAD']),
      dirty: git(process.cwd(), ['status', '--porcelain']).length > 0,
    }
  } catch {
    return { branch: 'unknown', commit: '0'.repeat(40), dirty: true }
  }
}

/** The local repository the reviewed head and base are read from. */
async function makeRepository(root: string): Promise<{ repo: string; baseSha: string; headSha: string; diff: string }> {
  const repo = join(root, 'repo')
  await mkdir(join(repo, 'src'), { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  await writeFile(join(repo, 'src/math.ts'), baseFile, 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['-c', 'user.email=spike@example.com', '-c', 'user.name=Spike', 'commit', '-qm', 'base'])
  const baseSha = git(repo, ['rev-parse', 'HEAD'])
  await writeFile(join(repo, 'src/math.ts'), headFile, 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['-c', 'user.email=spike@example.com', '-c', 'user.name=Spike', 'commit', '-qm', 'head'])
  const headSha = git(repo, ['rev-parse', 'HEAD'])
  const diff = git(repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', baseSha, headSha])
  return { repo, baseSha, headSha, diff }
}

/** A read-only GitHub view with exactly the three pulls the service reads: snapshot, diff and checks. */
function fakeCommands(options: { baseSha: string; headSha: string; diff: string }): ReviewCommands {
  const pull = {
    number: prNumber, title: 'G-spike review', body: 'A local change for the review micro-agent spike.',
    user: { login: 'agent-bot' }, head: { sha: options.headSha }, base: { sha: options.baseSha }, state: 'open', merged: false,
  }
  return {
    at: () => ({
      api: async (first: unknown, ...rest: unknown[]) => {
        const path = typeof first === 'string' ? first : String(rest[0] ?? '')
        if (path === `pulls/${prNumber}`) return typeof first === 'string' ? options.diff : pull
        if (path.endsWith('/check-runs')) return { total_count: 0, check_runs: [] }
        if (path.endsWith('/status')) return { state: 'success', total_count: 0 }
        throw new Error(`fake GitHub command not implemented: ${path}`)
      },
    }),
  } as unknown as ReviewCommands
}

/** A store whose records and head ledger live in one map, so a record is read back exactly as it was written. */
function memoryStore() {
  const values = new Map<string, unknown>()
  const keys: string[] = []
  return {
    get(key: string) { return values.get(key) },
    set(key: string, value: unknown) { if (!values.has(key)) keys.push(key); values.set(key, value) },
    keys(prefix: string | { prefix: string }) {
      const head = typeof prefix === 'string' ? prefix : prefix.prefix
      return keys.filter(name => name.startsWith(head))
    },
    family: KV.review.record as unknown as ReviewKeyFamily,
  }
}

/** Run one local review and return the signed delegation, the chain and the verifier's verdict. */
export async function runGSpike(options: GSpikeOptions = {}): Promise<GSpikeOutcome> {
  const now = options.now ?? new Date().toISOString()
  const root = await mkdtemp(join(tmpdir(), 'dsh-review-g-spike-'))
  const outDir = options.outDir ?? join(root, 'out')
  const { repo, baseSha, headSha, diff } = await makeRepository(root)
  // The CLI is bundled for the spike, so its own `import.meta.url` is not the repository root; resolve from cwd.
  const fixture = options.fixture ?? resolve('tests/fixtures/pr-agent-review.json')
  const fakeBin = options.fakeBin ?? resolve('scripts/review-spike/fake-pr-agent.mjs')
  chmodSync(fakeBin, 0o755)
  const rawPath = join(root, 'producer-claim.json')
  const envCapturePath = join(root, 'child-environment.json')
  const adapterTemp = join(root, 'pr-agent-tmp')
  await mkdir(adapterTemp, { recursive: true })

  const engineConfig: ReviewEngineConfig = { name: 'pr-agent', version: '0.51.0', finderModel: 'fake-model' }
  const engine = budgetedEngine(createPrAgentReviewEngine({
    command: process.execPath,
    commandArgs: [fakeBin],
    model: 'fake-model',
    engineVersion: '0.51.0',
    timeoutMs: 60_000,
    tempRoot: adapterTemp,
    env: {
      PATH: CHILD_PATH,
      OPENAI__KEY: FAKE_MODEL_KEY,
      OPENAI__API_BASE: 'http://127.0.0.1:9/v1',
      CONFIG__MODEL: 'fake-model',
      SPIKE_FIXTURE_PATH: fixture,
      SPIKE_RAW_OUTPUT: rawPath,
      SPIKE_ENV_CAPTURE: envCapturePath,
      ...options.fixtureVariant === undefined ? {} : { SPIKE_FIXTURE_VARIANT: options.fixtureVariant },
      // These must never reach the child; the adapter strips the names it knows.
      GITHUB_TOKEN: 'must-not-reach-the-child',
      GH_TOKEN: 'must-not-reach-the-child',
      GIT_ASKPASS: '/must/not/reach',
      SSH_AUTH_SOCK: '/must/not/reach',
    },
  }))

  const store = memoryStore()
  let capturedJob: ReviewJob | undefined
  const host: ReviewServiceHost = {
    store: store as unknown as ReviewServiceHost['store'],
    records: KV.review.record as unknown as ReviewKeyFamily,
    ledgers: KV.review.heads as unknown as (repository: string, prNumber: number) => never,
    commands: () => fakeCommands({ baseSha, headSha, diff }),
    agentLogin: () => 'agent-bot',
    engine: () => engineConfig,
    checkout: () => ({ path: repo, headSha }),
    checkoutRoot: () => join(root, 'review-worktrees'),
    run: async (job, head) => {
      capturedJob = job
      return engine.run(job, head)
    },
    now: () => now,
  }

  const paths = [...new Set(changedPaths(diff))].sort((left, right) => left.localeCompare(right))
  const source = sourceOf()
  const payload: ReviewDelegationPayload = {
    schemaVersion: 1,
    kind: 'review.delegation/0',
    prototype: PROTOTYPE,
    delegationId: `review-delegation-${randomUUID()}`,
    nonce: randomUUID(),
    issuedAt: now,
    expiresAt: new Date(Date.parse(now) + 3_600_000).toISOString(),
    issuer: ISSUER,
    subject: { id: 'reviewer:spike/pr-agent', engine: { name: 'pr-agent', version: '0.51.0', model: 'fake-model' } },
    spawn: { kind: 'review.spawn/0', parent: ISSUER.id, child: 'reviewer:spike/pr-agent', createdAt: now },
    scope: { repository, prNumber, baseSha, headSha, paths },
    budget: { timeoutMs: REVIEW_BUDGET.timeoutMs, maxTokens: REVIEW_BUDGET.maxTokens },
    authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false },
    evidence: { required: ['review-record', 'findings-digest', 'engine-fingerprint', 'raw-engine-output'] },
  }
  const keys = createDelegationKeys()
  const delegation: SignedDelegation = signDelegation(payload, keys.privateKey, keys.publicKey)

  const service = new ReviewService(host)
  const answer = await service.requesting({ repository, prNumber, requester: REQUESTER })
  if (!answer.ok) {
    const denial = denialOf(delegation, answer.refusal, now)
    await mkdir(outDir, { recursive: true })
    await writeFile(join(outDir, 'denial.json'), JSON.stringify(denial, null, 2), 'utf8')
    await writeFile(join(outDir, 'summary.md'), [
      '# Review micro-agent G-spike denial',
      '',
      `- Delegation: ${denial.delegationId}`,
      `- Delegation digest: ${denial.delegationDigest}`,
      `- Actor: ${denial.actor}`,
      `- Subject: ${denial.subject}`,
      `- Reason: ${denial.reason}`,
      `- Message: ${denial.message}`,
      `- At: ${denial.at}`,
      '',
    ].join('\n'), 'utf8')
    return { root, outDir, denial }
  }
  if (!capturedJob) throw new Error('the service did not hand the engine a job')

  // `requesting` wraps the answer (`review`, `view`, `current`), so the record is one level in.
  const stored = answer.review
  const record = stored.review
  const raw = await readFile(rawPath, 'utf8')
  const result: ReviewResult = resultOf(record)
  const bundle: ReviewEvidenceBundle = {
    schemaVersion: 1,
    kind: 'review.evidence/0',
    generatedAt: now,
    prototype: PROTOTYPE,
    source,
    delegation,
    job: capturedJob,
    producerClaim: { raw, digest: sha256(raw), source: 'fake-pr-agent@0.51.0' },
    result,
    record,
    recordKey: recordKey(capturedJob),
    view: stored.view,
  }
  const verdict = verifyReviewBundle(bundle, { secrets: [FAKE_MODEL_KEY] })

  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, 'bundle.json'), JSON.stringify(bundle, null, 2), 'utf8')
  await writeFile(join(outDir, 'delegation.json'), JSON.stringify(delegation, null, 2), 'utf8')
  await writeFile(join(outDir, 'record.json'), JSON.stringify(record, null, 2), 'utf8')
  const receipt = {
    schemaVersion: 1,
    kind: 'review.receipt/0',
    generatedAt: now,
    delegationId: payload.delegationId,
    recordKey: recordKey(capturedJob),
    verifiedAt: verdict.checkedAt,
    producedAt: record.createdAt,
    uncancellable: true,
    verdict: verdict.ok ? 'PASS' : 'FAIL',
    checks: verdict.checks,
  }
  await writeFile(join(outDir, 'receipt.json'), JSON.stringify(receipt, null, 2), 'utf8')
  const envCapture = JSON.parse(await readFile(envCapturePath, 'utf8')) as Record<string, unknown>
  await writeFile(join(outDir, 'child-environment.json'), JSON.stringify(envCapture, null, 2), 'utf8')
  const failed = verdict.checks.filter(item => !item.ok)
  const summary = [
    '# Review micro-agent G-spike run',
    '',
    `- Generated: ${now}`,
    `- Verified at: ${verdict.checkedAt}`,
    `- Produced at: ${record.createdAt}`,
    `- Source: ${source.branch}@${source.commit}${source.dirty ? ' (dirty)' : ' (clean)'}`,
    `- Prototype: ${PROTOTYPE.name} (${PROTOTYPE.contract}, ${PROTOTYPE.status}); not a federation authority format`,
    `- Delegation: ${payload.delegationId}`,
    `- Issuer: ${payload.issuer.id}`,
    `- Subject: ${payload.subject.id} (${payload.subject.engine.name}@${payload.subject.engine.version}, ${payload.subject.engine.model})`,
    `- Scope: ${repository}#${prNumber} ${baseSha}..${headSha}`,
    `- Paths: ${paths.join(', ')}`,
    `- Budget: timeout ${payload.budget.timeoutMs} ms, max tokens ${payload.budget.maxTokens}`,
    `- Authority: ${payload.authority.mode}; mayPost=${payload.authority.mayPost}; mayMerge=${payload.authority.mayMerge}; mayApprove=${payload.authority.mayApprove}`,
    `- Record key: ${recordKey(capturedJob)}`,
    `- Findings: ${result.findings.length}`,
    `- Verdict: ${verdict.ok ? 'PASS' : 'FAIL'}`,
    `- Cancellation: not implemented in this spike (receipt.uncancellable = true)`,
    '',
    '## Checks',
    '',
    ...verdict.checks.map(item => `- ${item.ok ? 'PASS' : 'FAIL'} \`${item.id}\`: ${item.detail}`),
    '',
    ...failed.length ? ['## Failed', '', ...failed.map(item => `- \`${item.id}\`: ${item.detail}`), ''] : [],
    '## Notes',
    '',
    '- The model is a fake executable and a captured v0.51.0 response; no live provider was called.',
    '- The verifier shares the contract imports with the producer; this proves the chain and the checks, not verifier independence.',
    '- The delegation signature uses an ephemeral key generated for this run; a deployment would pin the issuer key.',
    '- The child gets a fixed PATH (/usr/local/bin:/usr/bin:/bin); the node binary is passed as an absolute command.',
    '- The adapter strips a known token list. A caller-supplied variable outside that list (for example GH_CONFIG_DIR) is the caller\'s responsibility; build the child env from scratch (#198 / #222).',
    '',
  ].join('\n')
  await writeFile(join(outDir, 'summary.md'), summary, 'utf8')

  return { root, outDir, bundle, verdict, envCapture, diff, baseSha, headSha }
}

/** Remove a run's temporary repository when a caller does not need it. */
export async function cleanGSpike(result: Pick<GSpikeResult, 'root'> | GSpikeDenialResult): Promise<void> {
  await rm(result.root, { recursive: true, force: true })
}

/** CLI entry: run, print a compact report and exit 0 only when every check passed. */
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const outIndex = args.indexOf('--out')
  const outDir = outIndex >= 0 ? resolve(args[outIndex + 1] ?? '') : undefined
  runGSpike({ outDir }).then(result => {
    if ('denial' in result) {
      console.log(JSON.stringify({
        ok: false,
        outDir: result.outDir,
        denial: result.denial,
        checks: [],
        failed: [`${result.denial.reason}: ${result.denial.message}`],
      }, null, 2))
      process.exit(1)
    }
    console.log(JSON.stringify({
      ok: result.verdict.ok,
      outDir: result.outDir,
      recordKey: result.bundle.recordKey,
      findings: result.bundle.result.findings.length,
      checks: result.verdict.checks.map(item => `${item.ok ? 'PASS' : 'FAIL'} ${item.id}`),
      failed: result.verdict.checks.filter(item => !item.ok).map(item => `${item.id}: ${item.detail}`),
    }, null, 2))
    process.exit(result.verdict.ok ? 0 : 1)
  }).catch(error => {
    console.error(error)
    process.exit(2)
  })
}
