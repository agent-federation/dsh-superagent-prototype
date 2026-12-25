/**
 * The first L1 CLI adapter: one `review.invocation/0` envelope becomes one `review.run/1` artifact and, when the
 * envelope asks for `chain`, one `review.receipt/1`. It reads an existing checkout, never clones or fetches, and writes
 * only under `--out`.
 *
 * Usage:
 *   node scripts/review/run.ts --invocation envelope.json --checkout /srv/widgets --out ./review.run \
 *     [--delegation delegation.json --issuer-key issuer.pem] \
 *     --engine-command /opt/pr-agent/bin/pr-agent --engine-model gpt-4.1 \
 *     [--engine-env-file provider.env --engine-env-names OPENAI__KEY,CONFIG__MODEL]
 *
 * `attested` mode is refused: it has no implementation yet (#222). This CLI never posts, merges or approves.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { checkoutHead, releaseHead } from '../../src/review/head.ts'
import { artifactText, invocationJob, parseReviewInvocation, verifyArtifact, type ReviewArtifact } from '../../src/review/invocation.ts'
import { strictDiffPaths } from '../../src/review/diff.ts'
import { reviewDigest } from '../../src/review/records.ts'
import { prAgentEngine } from '../../src/review/engines/configure.ts'
import type { PrAgentSetting } from '../../src/review/engines/configure.ts'
import type { SignedDelegation } from '../../src/review/delegation.ts'

const args = process.argv.slice(2)
const GIT = flag('--git') ?? '/usr/bin/git'
function flag(name: string): string | undefined {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}
function required(name: string): string {
  const value = flag(name)
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`)
  return value
}
function git(cwd: string, argv: string[]): string {
  return execFileSync(GIT, ['-C', cwd, ...argv], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim()
}
function remoteRepository(checkout: string): string | undefined {
  let url: string
  try { url = git(checkout, ['remote', 'get-url', 'origin']) } catch { return undefined }
  const https = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url)
  const ssh = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
  const match = https ?? ssh
  return match ? `${match[1]}/${match[2]}` : undefined
}
const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))
const sha256 = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`

try {
  const invocation = parseReviewInvocation(json(required('--invocation')))
  if (!isAbsolute(GIT)) throw new Error('--git must be an absolute path')
  const checkout = required('--checkout')
  if (!isAbsolute(checkout)) throw new Error('--checkout must be an absolute path')
  const out = required('--out')
  if (!isAbsolute(out)) throw new Error('--out must be an absolute path')
  const needsChain = invocation.verification.mode === 'chain'
  if (invocation.verification.mode === 'attested') throw new Error('attested verification has no implementation in this slice')
  const delegationPath = flag('--delegation')
  const issuerKey = flag('--issuer-key')
  if (needsChain && (delegationPath === undefined || issuerKey === undefined))
    throw new Error('chain verification requires --delegation and --issuer-key')
  const delegation = delegationPath === undefined ? undefined : json(delegationPath) as SignedDelegation

  // Both commits must be present; a missing one is a refusal, not an empty diff.
  for (const sha of [invocation.target.baseSha, invocation.target.headSha]) git(checkout, ['cat-file', '-e', `${sha}^{commit}`])
  const override = flag('--remote')
  if (override !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(override))
    throw new Error('--remote must be owner/name')
  const remote = override ?? remoteRepository(checkout)
  if (override !== undefined && override.toLowerCase() !== invocation.target.repository.toLowerCase())
    throw new Error(`--remote is ${override}, not the delegated ${invocation.target.repository}`)
  if (remote !== undefined && remote.toLowerCase() !== invocation.target.repository.toLowerCase())
    throw new Error(`the checkout remote is ${remote}, not the delegated ${invocation.target.repository}`)
  try { git(checkout, ['merge-base', '--is-ancestor', invocation.target.baseSha, invocation.target.headSha]) }
  catch { throw new Error('the delegated base is not an ancestor of the delegated head') }
  const diff = execFileSync(GIT, ['-C', checkout, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
    '--src-prefix=a/', '--dst-prefix=b/', invocation.target.baseSha, invocation.target.headSha],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trimEnd()
  if (diff.length === 0) throw new Error('the checkout has no diff for the delegated commit pair')

  const job = invocationJob(invocation, { diff })
  const paths = strictDiffPaths(diff)

  const command = required('--engine-command')
  const setting: PrAgentSetting = {
    command,
    commandArgs: [],
    model: flag('--engine-model') ?? invocation.review.engine.finderModel ?? '',
    engineVersion: invocation.review.engine.version ?? '0.51.0',
    timeoutMs: invocation.budget.timeoutMs,
    tempRoot: '',
    envNames: (flag('--engine-env-names') ?? '').split(',').map(value => value.trim()).filter(Boolean),
    env: {},
    providerEnvFiles: flag('--engine-env-file') === undefined ? [] : [flag('--engine-env-file')!],
  }
  const composed = prAgentEngine(setting)
  if (composed.problem) throw new Error(composed.problem)

  const worktreeRoot = mkdtempSync(join(tmpdir(), 'dsh-review-'))
  try {
    const head = await checkoutHead(join(worktreeRoot, 'head'), invocation.target.headSha, { path: checkout, headSha: invocation.target.headSha })
    const snapshot = join(worktreeRoot, 'files')
    const copied = await head.copy(paths, snapshot)
    // A deletion has no file at the head to copy; the diff still declares it, and the engine reviews the diff. Only
    // non-deletion paths that vanished are surprising, and they are recorded as a limitation rather than a refusal.
    const missing = paths.filter(path => !copied.includes(path))
    const outcome = await composed.engine.run(job, { root: snapshot, paths: copied })
    if (!outcome.ok) throw new Error(outcome.refusal.message)
    if (outcome.raw === undefined) throw new Error('the engine did not preserve its raw output; chain cannot bind it')
    const result = outcome.review
    const usage = result.usage === undefined ? undefined : { ...result.usage, ...result.durationMs === undefined ? {} : { durationMs: result.durationMs } }
    const artifact: ReviewArtifact = {
      schemaVersion: 1,
      kind: 'review.run/1',
      invocation,
      job,
      producer: { raw: outcome.raw, digest: sha256(outcome.raw) },
      result,
      findingsDigest: reviewDigest(result),
      ...usage === undefined ? {} : { usage },
      engine: { name: job.engine.name, ...job.engine.version === undefined ? {} : { version: job.engine.version },
        ...result.engine === undefined ? {} : { engineName: result.engine },
        ...job.engine.finderModel === undefined ? {} : { finderModel: job.engine.finderModel },
        configDigest: invocation.review.configDigest },
      checkout: { ...remote === undefined ? {} : { remote }, baseAncestor: true },
      limitations: missing.length === 0 ? [] : [`paths absent from the reviewed head (deletions or non-regular files): ${missing.join(', ')}`],
      ...delegation === undefined ? {} : { delegation },
    }
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'review.run.json'), artifactText(artifact), { mode: 0o600 })
    const receipt = verifyArtifact(artifact, { ...issuerKey === undefined ? {} : { trustedIssuerKey: readFileSync(issuerKey, 'utf8') } })
    writeFileSync(join(out, 'review.receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })
    console.log(JSON.stringify({ verdict: receipt.verdict, mode: receipt.mode, artifact: join(out, 'review.run.json'),
      receipt: join(out, 'review.receipt.json'), checks: receipt.checks.length, failed: receipt.checks.filter(check => !check.ok).map(check => check.id) }, null, 2))
    process.exitCode = receipt.verdict === 'fail' ? 1 : 0
  } finally {
    await releaseHead(join(worktreeRoot, 'head'), checkout).catch(() => undefined)
    rmSync(worktreeRoot, { recursive: true, force: true })
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 2
}
