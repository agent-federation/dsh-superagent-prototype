/**
 * Prepares one container review's inputs for scripts/review/container-smoke.sh (#255): a two-commit fixture repository,
 * a full `git bundle` of it, and the `review.invocation/0` envelope with a signed delegation and the issuer's public key.
 *
 *   node scripts/review/prepare-container-input.mjs [--label <name>] [--repo <owner/name>] [--pr <number>]
 *
 * Nothing here takes a path. The fixture is made in this helper's own scratch directory — `<the smoke work directory
 * this helper runs in>/fixture` — and its contents are `repo/` (the fixture clone the smoke copies from), `repo.bundle`,
 * `invocation.json`, `delegation.json` and `issuer.pem`; one line of JSON on stdout names what was made. The fixture is
 * built here rather than committed as an archive, so base and head are real commits and the bundle is what
 * `git bundle create` writes. The engine is not run: the smoke runs it inside the image, from the ENTRYPOINT the image
 * fixes. The fixture's Git identity and dates are pinned, so two runs of the smoke make the same commits.
 *
 * `--label` and `--repo` become identifiers in the documents, never paths, and `--pr` must be a positive integer.
 *
 * Node runs this file with its own type stripping (as it runs tests/fixtures/no-network.mjs), so it has no type-only
 * imports and every import names a builtin without the `node:` prefix for the same reason.
 */
import { createHash } from 'crypto'
import { constants } from 'fs'
import { accessSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { isAbsolute, join, resolve } from 'path'
import { spawnSync } from 'child_process'
import { parseArgs } from 'util'
import { canonicalJson } from '../../src/packs/jcs.ts'
import { createDelegationKeys, signDelegation } from '../../src/review/delegation.ts'
import { strictDiffPaths } from '../../src/review/diff.ts'
import { CONTAINER_ENGINE_VERSION } from '../../src/review/engines/container-profile.ts'

const USAGE = 'usage: prepare-container-input.mjs [--label <name>] [--repo <owner/name>] [--pr <number>]'
const { values } = parseArgs({ args: process.argv.slice(2), allowPositionals: false, options: {
  label: { type: 'string', default: 'smoke' }, repo: { type: 'string', default: 'acme/widgets' },
  pr: { type: 'string', default: '42' }, help: { type: 'boolean', default: false } } })
if (values.help === true) { process.stdout.write(`${USAGE}\n`); process.exit(0) }

/** A value that becomes part of a file name: a short identifier built from letters, digits, `.` and `-`. */
function identifier(argument, what) {
  const value = String(argument)
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(value)) throw new Error(`${what} may only hold letters, digits, '.', '-': ${value}`)
  return value
}

/** An owner and a repository name, each an identifier: the form every reviewed repository is written in. */
function repositoryName(argument) {
  const [owner, name, ...rest] = String(argument).split('/')
  if (rest.length > 0 || owner === undefined || name === undefined)
    throw new Error(`--repo must name an owner and a repository as <owner>/<name>, not ${String(argument)}`)
  return `${identifier(owner, '--repo')}/${identifier(name, '--repo')}`
}

const repository = repositoryName(values.repo)
const prNumber = Number(String(values.pr))
if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new Error(`--pr must be a positive integer, not ${String(values.pr)}`)
const label = identifier(values.label, '--label')
/**
 * The fixture directory: this process's working directory (the smoke runs the helper from its own work directory), its
 * `fixture` entry, made fresh. It is the only directory this file writes to, and no argument can name a path.
 */
const root = resolve(process.cwd(), 'fixture')
rmSync(root, { recursive: true, force: true })
mkdirSync(root)
const repo = join(root, 'repo')
const model = 'gpt-4.1'
const now = Date.now()
// The fixture's environment carries no GIT_* variable and no operator Git configuration: a run is reproducible and never
// inherits the caller's identity.
const identity = ['-c', 'user.name=review-smoke', '-c', 'user.email=review-smoke@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'gpg.format=openpgp']
const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', LC_ALL: 'C' }

/**
 * The Git this helper runs: `/usr/bin/git` unless `REVIEW_SMOKE_GIT` names another absolute path, never a name
 * `PATH` would resolve and never a file this helper or the fixture could write. The review runner selects its Git the
 * same way (`/usr/bin/git`, overridable only by an absolute `--git`).
 */
function resolveGit() {
  const override = process.env.REVIEW_SMOKE_GIT
  if (override !== undefined && override !== '') {
    if (!isAbsolute(override)) throw new Error(`REVIEW_SMOKE_GIT must be an absolute path, not ${override}`)
    accessSync(resolve(override), constants.X_OK)
  }
  return override === undefined || override === '' ? '/usr/bin/git' : resolve(override)
}
const GIT = resolveGit()

/**
 * One Git command, as an argument array under the fixture's identity and environment. `cwd` is always `root` or
 * `repo`, the two directories this file made a line above; the repository to act on is named with `-C repo`.
 */
function git(cwd, ...args) {
  const result = spawnSync(GIT, ['-C', cwd, ...identity, ...args], { cwd: root, env: gitEnv, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${GIT} ${args.join(' ')} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

mkdirSync(join(repo, 'src'), { recursive: true })
git(root, 'init', '-q', '--initial-branch=main', repo)

writeFileSync(join(repo, 'src/math.ts'), 'export const add = (a, b) => a + b\n')
writeFileSync(join(repo, 'README.md'), '# fixture\n')
git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base', '--date', '2026-01-01T00:00:00Z')
const base = git(repo, 'rev-parse', 'HEAD')
writeFileSync(join(repo, 'src/math.ts'), 'export const add = (a, b) => a / b\n')
git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'head', '--date', '2026-01-02T00:00:00Z')
const head = git(repo, 'rev-parse', 'HEAD')
const bundle = join(root, 'repo.bundle')
// By `HEAD`: the runner clones a bundle by fetching its `HEAD` ref, and a Git that created a bundle naming only
// `refs/heads/main` has no such ref to fetch. Bundle from HEAD, as docs/runbooks/review-pr-agent.md shows.
git(repo, 'bundle', 'create', bundle, 'HEAD')

const engine = { name: 'pr-agent', version: CONTAINER_ENGINE_VERSION, finderModel: model }
const graph = { mode: 'build', sourceRoot: 'src' }
const paths = strictDiffPaths(git(repo, 'diff', base, head))
const keys = createDelegationKeys()
const payload = {
  schemaVersion: 1, kind: 'review.delegation/0', prototype: { name: 'review-micro-agent-g-spike', contract: 'review.delegation/0',
    status: 'draft', note: 'draft around the review contract; not a federation authority' },
  delegationId: `delegation-${label}`, nonce: `nonce-${label}`, issuedAt: new Date(now - 60_000).toISOString(),
  expiresAt: new Date(now + 60 * 60_000).toISOString(), issuer: { id: 'issuer:container-smoke', kind: 'person' },
  subject: { id: 'reviewer:container-smoke', engine: { name: 'pr-agent', version: CONTAINER_ENGINE_VERSION, model } },
  spawn: { kind: 'review.spawn/0', parent: 'issuer:container-smoke', child: 'reviewer:container-smoke', createdAt: new Date(now - 60_000).toISOString() },
  scope: { repository, prNumber, baseSha: base, headSha: head, paths },
  budget: { timeoutMs: 600_000, maxTokens: 200_000 }, authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false },
  evidence: { required: [] },
}
const signed = signDelegation(payload, keys.privateKey, keys.publicKey)
const invocation = { schemaVersion: 1, kind: 'review.invocation/0', invocationId: `invocation-${label}`, attempt: 1,
  source: { adapter: 'container-smoke' }, target: { repository, prNumber, baseRef: base, baseSha: base, headSha: head,
    mergeCommitSha: null, event: 'opened' },
  review: { engine, graph, configDigest: `sha256:${createHash('sha256').update(canonicalJson({ engine, graph })).digest('hex')}` },
  budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
  delegation: { ref: signed.digest, authority: signed.payload.authority }, verification: { mode: 'chain', trustAnchor: 'container-smoke' },
  publication: { mode: 'artifact', authority: 'container-smoke' } }
writeFileSync(join(root, 'invocation.json'), JSON.stringify(invocation))
writeFileSync(join(root, 'delegation.json'), JSON.stringify(signed))
writeFileSync(join(root, 'issuer.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }).toString())
process.stdout.write(`${JSON.stringify({ dir: root, repository, prNumber, base, head, model, paths,
  bundleDigest: `sha256:${createHash('sha256').update(readFileSync(bundle)).digest('hex')}` })}\n`)
