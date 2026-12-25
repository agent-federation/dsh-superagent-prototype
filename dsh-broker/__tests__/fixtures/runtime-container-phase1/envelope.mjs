// Writes the review.invocation/0 envelope of the phase-1 evidence: the pinned pair and this build's engine identity.
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { canonicalJson } from '../../../../src/packs/jcs.ts'

const [out, base, head] = process.argv.slice(2)
const engine = { name: 'pr-agent', version: '0.51.0', finderModel: 'gpt-4.1' }
const graph = { mode: 'build', sourceRoot: 'src' }
const configDigest = `sha256:${createHash('sha256').update(canonicalJson({ engine, graph })).digest('hex')}`
writeFileSync(out, JSON.stringify({
  schemaVersion: 1, kind: 'review.invocation/0', invocationId: 'container-phase1-evidence', attempt: 1,
  source: { adapter: 'container' },
  target: { repository: 'acme/widgets', prNumber: 42, baseRef: base, baseSha: base, headSha: head, mergeCommitSha: null, event: 'opened' },
  review: { engine, graph, configDigest },
  budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
  delegation: { ref: `sha256:${'0'.repeat(64)}`, authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false } },
  verification: { mode: 'none', trustAnchor: null },
  publication: { mode: 'artifact', authority: 'demo' },
}, null, 2) + '\n')
