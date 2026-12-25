/** The L1 CLI end to end: a fake executable behind the real PR-Agent adapter, the real receipt verifier and native TS. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalJson } from '../src/packs/jcs.ts'
import { createDelegationKeys, signDelegation, type ReviewDelegationPayload } from '../src/review/delegation.ts'
import { strictDiffPaths } from '../src/review/diff.ts'
import { runReviewInvocation } from '../src/review/runner.ts'
import type { ReviewArtifact } from '../src/review/invocation.ts'
import { gitEnv } from './fixtures/git.ts'

const FILE = 'src/math.ts'
const RAW = JSON.stringify({ review: { key_issues_to_review: [{ relevant_file: FILE, issue_header: 'Wrong operator',
  issue_content: 'The function divides', start_line: 1, end_line: 1, existing_code: 'a / b', improved_code: 'a + b', confidence: 8 }],
  security_concerns: 'No', risk_level: 'medium', relevant_tests: 'No' }, usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  coverage: { total_chunks: 1, failed_chunks: 0, files_not_reviewed: [], files_partially_reviewed: [] } })
let dir: string
beforeEach(() => { dir = mkdtempSync(join(process.cwd(), '.review-cli-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('scripts/review/run.ts', () => {
  it('runs the composed adapter with a deleted path, writes review.run/1 and a passing chain receipt', async () => {
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'src'), { recursive: true })
    const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { env: gitEnv() }).toString().trim()
    execFileSync('git', ['init', '-q', repo], { env: gitEnv() })
    git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
    writeFileSync(join(repo, FILE), 'export const add = (a, b) => a + b\n')
    writeFileSync(join(repo, 'src/old.ts'), 'export const old = true\n')
    git('add', '-A'); git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    git('rm', '-q', 'src/old.ts')
    writeFileSync(join(repo, FILE), 'export const add = (a, b) => a / b\n')
    git('add', '-A'); git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'head')
    const head = git('rev-parse', 'HEAD')
    const diff = git('diff', base, head)
    const paths = strictDiffPaths(diff)

    const keys = createDelegationKeys()
    const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const engine = { name: 'pr-agent' as const, version: '0.51.0', finderModel: 'gpt-4.1' }
    const graph = { mode: 'build' as const, sourceRoot: 'src' }
    const now = Date.now()
    const payload: ReviewDelegationPayload = {
      schemaVersion: 1, kind: 'review.delegation/0', prototype: { name: 'review-micro-agent-g-spike', contract: 'review.delegation/0',
        status: 'draft', note: 'draft around the review contract; not a federation authority' },
      delegationId: 'delegation-1', nonce: 'nonce-1', issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 60_000).toISOString(),
      issuer: { id: 'issuer:test', kind: 'person' }, subject: { id: 'reviewer:test', engine: { name: 'pr-agent', version: '0.51.0', model: 'gpt-4.1' } },
      spawn: { kind: 'review.spawn/0', parent: 'issuer:test', child: 'reviewer:test', createdAt: new Date(now - 60_000).toISOString() },
      scope: { repository: 'acme/widgets', prNumber: 42, baseSha: base, headSha: head, paths },
      budget: { timeoutMs: 600_000, maxTokens: 200_000 }, authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false },
      evidence: { required: [] },
    }
    const signed = signDelegation(payload, keys.privateKey, keys.publicKey)
    const configDigest = `sha256:${createHash('sha256').update(canonicalJson({ engine, graph })).digest('hex')}`
    const invocation = { schemaVersion: 1, kind: 'review.invocation/0', invocationId: 'invocation-1', attempt: 1,
      source: { adapter: 'cli' }, target: { repository: 'acme/widgets', prNumber: 42, baseRef: base, baseSha: base, headSha: head,
        mergeCommitSha: null, event: 'opened' }, review: { engine, graph, configDigest },
      budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
      delegation: { ref: signed.digest, authority: signed.payload.authority }, verification: { mode: 'chain', trustAnchor: 'test' },
      publication: { mode: 'artifact', authority: 'test' } }
    writeFileSync(join(dir, 'invocation.json'), JSON.stringify(invocation))
    writeFileSync(join(dir, 'delegation.json'), JSON.stringify(signed))
    writeFileSync(join(dir, 'issuer.pem'), publicKey)
    const executable = join(dir, 'pr-agent')
    writeFileSync(executable, `#!/bin/sh\nout=""; prev=""\nfor arg in "$@"; do\n  if [ "$prev" = "--json-output" ]; then out="$arg"; fi\n  prev="$arg"\ndone\ncat > "$out" <<'JSON'\n${RAW}\nJSON\n`)
    execFileSync('chmod', ['0755', executable])
    const out = join(dir, 'out')
    execFileSync('node', ['scripts/review/run.ts', '--invocation', join(dir, 'invocation.json'), '--checkout', repo, '--out', out,
      '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem'), '--engine-command', executable, '--engine-model', 'gpt-4.1'],
    { cwd: process.cwd(), encoding: 'utf8' })
    const receipt = JSON.parse(readFileSync(join(out, 'review.receipt.json'), 'utf8')) as { verdict: string; checks: { id: string; ok: boolean }[] }
    expect(receipt.verdict).toBe('pass')
    expect(receipt.checks.every(check => check.ok)).toBe(true)
    const cliArtifact = JSON.parse(readFileSync(join(out, 'review.run.json'), 'utf8')) as ReviewArtifact
    expect(cliArtifact).toMatchObject({ kind: 'review.run/1' })
    // The library path returns exactly the artifact the CLI wrote, given the same engine result.
    const direct = await runReviewInvocation({ invocation, checkout: repo, delegation: signed, trustedIssuerKey: publicKey,
      engine: { run: async () => ({ ok: true, raw: cliArtifact.producer.raw!, review: cliArtifact.result! }) } })
    expect(direct.artifact).toEqual(cliArtifact)
  })

  it('resolves a dry run without an engine or output directory', () => {
    const repo = join(dir, 'dry-repo')
    mkdirSync(join(repo, 'src'), { recursive: true })
    const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { env: gitEnv() }).toString().trim()
    execFileSync('git', ['init', '-q', repo], { env: gitEnv() })
    git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
    writeFileSync(join(repo, FILE), 'export const add = (a, b) => a + b\n')
    git('add', '-A'); git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    writeFileSync(join(repo, FILE), 'export const add = (a, b) => a / b\n')
    git('add', '-A'); git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'head')
    const head = git('rev-parse', 'HEAD')
    const engine = { name: 'pr-agent' as const, version: '0.51.0', finderModel: 'gpt-4.1' }
    const graph = { mode: 'build' as const, sourceRoot: 'src' }
    const invocation = { schemaVersion: 1, kind: 'review.invocation/0', invocationId: 'dry-1', attempt: 1, source: { adapter: 'cli' },
      target: { repository: 'acme/widgets', prNumber: 42, baseRef: base, baseSha: base, headSha: head, mergeCommitSha: null, event: 'opened' },
      review: { engine, graph, configDigest: `sha256:${createHash('sha256').update(canonicalJson({ engine, graph })).digest('hex')}` },
      budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
      delegation: { ref: `sha256:${'0'.repeat(64)}`, authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false } },
      verification: { mode: 'none', trustAnchor: null }, publication: { mode: 'artifact', authority: 'test' } }
    writeFileSync(join(dir, 'dry-invocation.json'), JSON.stringify(invocation))
    const output = execFileSync('node', ['scripts/review/run.ts', '--dry-run', '--invocation', join(dir, 'dry-invocation.json'),
      '--checkout', repo], { cwd: process.cwd(), encoding: 'utf8' })
    const parsed = JSON.parse(output) as { dryRun: boolean; paths: string[]; remote: string; baseAncestor: boolean }
    expect(parsed).toMatchObject({ dryRun: true, paths: [FILE], remote: 'acme/widgets', baseAncestor: true })

    const failing = join(dir, 'failing-pr-agent')
    writeFileSync(failing, '#!/bin/sh\nexit 7\n')
    execFileSync('chmod', ['0755', failing])
    const out = join(dir, 'refusal-out')
    // An engine refusal is written as an artifact and also exits non-zero: the review is on disk, but no review came out.
    const refusal = spawnSync('node', ['scripts/review/run.ts', '--invocation', join(dir, 'dry-invocation.json'), '--checkout', repo, '--out', out,
      '--engine-command', failing], { cwd: process.cwd(), encoding: 'utf8' })
    expect(refusal.status).toBe(2)
    const artifact = JSON.parse(readFileSync(join(out, 'review.run.json'), 'utf8')) as { refusal?: { reason: string }; result?: unknown }
    const receipt = JSON.parse(readFileSync(join(out, 'review.receipt.json'), 'utf8')) as { verdict: string }
    expect(artifact.refusal).toBeDefined()
    expect(artifact.result).toBeUndefined()
    expect(receipt.verdict).toBe('unverified')
  })
})
