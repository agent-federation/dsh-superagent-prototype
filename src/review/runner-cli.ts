#!/usr/bin/env node
/**
 * Thin CLI over `runReviewInvocation`. It parses flags, composes the PR-Agent engine, writes the returned artifact and
 * receipt under an absolute `--out`, and exits. The review mechanics live in `src/review/runner.ts`.
 *
 * `attested` is refused: it has no implementation yet (#222). This CLI never posts, merges or approves.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { artifactText, parseReviewInvocation } from './invocation.ts'
import { resolveReviewInvocation, runReviewInvocation } from './runner.ts'
import { prAgentEngine, type PrAgentSetting } from './engines/configure.ts'
import type { SignedDelegation } from './delegation.ts'

const args = process.argv.slice(2)
// The CLI does not route its Git calls through head.ts's `git()`, so the host's REVIEW_GIT_COMMANDS allowlist is not
// enforced here: on the host path it is a guard, and for this CLI it is an explicit record of the same read-only
// intent. The runner uses its own `--git` binary (an absolute path, checked) and makes only read-only calls that
// write no ref, object or worktree: `cat-file -e` checks the two pinned commits exist and prints nothing, `remote
// get-url origin` reads the clone's own remote URL without reaching the network, `merge-base --is-ancestor` reads the
// commit graph to confirm the base lies behind the head, and `diff` runs in this process over the two pinned commits
// with `--no-ext-diff`/`--no-textconv`, so no configured helper runs. This CLI calls no other Git; `cat-file` and
// `remote` are outside the host's list only because the host path never calls them. A caller who needs the allowlist
// enforced rather than recorded runs the host path, not this CLI; docs/016 states the same rule.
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
const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))

try {
  const invocation = parseReviewInvocation(json(required('--invocation')))
  if (!isAbsolute(GIT)) throw new Error('--git must be an absolute path')
  const checkout = required('--checkout')
  if (!isAbsolute(checkout)) throw new Error('--checkout must be an absolute path')
  const needsChain = invocation.verification.mode === 'chain'
  const delegationPath = flag('--delegation')
  const issuerKeyPath = flag('--issuer-key')
  if (needsChain && (delegationPath === undefined || issuerKeyPath === undefined))
    throw new Error('chain verification requires --delegation and --issuer-key')
  const delegation = delegationPath === undefined ? undefined : json(delegationPath) as SignedDelegation
  const trustedIssuerKey = issuerKeyPath === undefined ? undefined : readFileSync(issuerKeyPath, 'utf8')
  if (args.includes('--dry-run')) {
    const facts = await resolveReviewInvocation({ invocation, checkout, delegation, trustedIssuerKey, git: GIT, remote: flag('--remote') })
    console.log(JSON.stringify({ dryRun: true, repository: facts.invocation.target.repository, prNumber: facts.invocation.target.prNumber,
      baseSha: facts.invocation.target.baseSha, headSha: facts.invocation.target.headSha, remote: facts.remote ?? null,
      baseAncestor: facts.baseAncestor, paths: facts.paths, engine: facts.job.engine, budget: facts.job.budget }, null, 2))
    process.exit(0)
  }
  const out = required('--out')
  if (!isAbsolute(out)) throw new Error('--out must be an absolute path')

  const setting: PrAgentSetting = {
    command: required('--engine-command'),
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

  const { artifact, receipt } = await runReviewInvocation({ invocation, checkout, engine: composed.engine, delegation,
    trustedIssuerKey, git: GIT, remote: flag('--remote') })
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'review.run.json'), artifactText(artifact), { mode: 0o600 })
  writeFileSync(join(out, 'review.receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify({ verdict: receipt.verdict, mode: receipt.mode, artifact: join(out, 'review.run.json'),
    receipt: join(out, 'review.receipt.json'), checks: receipt.checks.length,
    failed: receipt.checks.filter(check => !check.ok).map(check => check.id) }, null, 2))
  process.exitCode = receipt.verdict === 'fail' ? 1 : 0
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 2
}
