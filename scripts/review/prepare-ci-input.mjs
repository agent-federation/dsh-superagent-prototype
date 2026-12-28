/**
 * Prepares the generated input contract of the Sandcovery CI review workflow (#258,
 * .github/workflows/review-smoke.yml): one `review.invocation/0` envelope, its full `git bundle` and an ephemeral signed
 * delegation, for the pull request the workflow is running on, and nothing else.
 *
 *   node scripts/review/prepare-ci-input.mjs --checkout <abs> --out <abs> --repository <owner/name> --pr <n> \
 *     --base <sha> --head <sha> [--model <name>] [--label review-poc]
 *   node scripts/review/prepare-ci-input.mjs fixture --dir <abs>     # a two-commit fixture, for the validator lane
 *
 * The first form builds the same input contract `scripts/review/prepare-real-input.mjs` builds for the local real-key
 * smoke (#256) — a full bundle from `HEAD`, a two-commit ancestry check, a signed delegation — but from a check written
 * with this repository's own `--out` handling and `--label`, because a CI launcher receives arguments from the event and
 * must refuse a path or an identifier it cannot trust before anything is written.
 *
 * `fixture` makes a two-commit repository with a pinned identity, date and remote, and one deleted file, so the diff
 * exercises the contract's deletions as well as its edits; it is how the CI workflow itself is validated outside a pull
 * request (scripts/review/ci-smoke.sh, .github/workflows/review-smoke.yml).
 *
 * Nothing here runs an engine, reads a provider key or writes outside `--out` (or `--dir`). Every path is an absolute,
 * operator-selected argument; `--repository`, `--pr`, the SHAs and `--label` become identifiers in the documents, never
 * paths, and each is validated before it is used.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { canonicalJson } from '../../src/packs/jcs.ts'
import { createDelegationKeys, signDelegation } from '../../src/review/delegation.ts'
import { CONTAINER_ENGINE_VERSION } from '../../src/review/engines/container-profile.ts'
import { strictDiffPaths } from '../../src/review/diff.ts'
import { isModelIdentifier } from '../../src/review/contracts.ts'

const USAGE = 'usage: prepare-ci-input.mjs --checkout <abs> --out <abs> --repository <owner/name> --pr <n> --base <sha> --head <sha> [--model <name>] [--label <name>]\n'
  + '       prepare-ci-input.mjs fixture --dir <abs>'
/** The model a review runs on when neither `--model` nor `REVIEW_MODEL` names one. */
const DEFAULT_MODEL = 'openai/deepseek-v4.1-flash-1017'
const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: {
  checkout: { type: 'string' }, out: { type: 'string' }, repository: { type: 'string' }, pr: { type: 'string' },
  base: { type: 'string' }, head: { type: 'string' }, model: { type: 'string' },
  label: { type: 'string', default: 'review-poc' }, dir: { type: 'string' },
  help: { type: 'boolean', default: false } } })
if (values.help === true) { process.stdout.write(`${USAGE}\n`); process.exit(0) }

/** An absolute path argument, resolved: the only paths this script reads or writes come from these. */
function absolutePath(value, name) {
  if (value === undefined || value.length === 0) throw new Error(`${USAGE}\n--${name} is required`)
  if (!isAbsolute(value)) throw new Error(`--${name} must be an absolute path, not ${value}`)
  return resolve(value)
}

/**
 * The Git this script runs: the absolute `/usr/bin/git`, and nothing else. A launcher of this workflow receives its
 * arguments from the event, so it takes no executable input at all — a CI job must not run a program its input names.
 */
const GIT = '/usr/bin/git'

/** The Git environment: no inherited `GIT_*` variable and no operator configuration, so a run is reproducible. */
function gitEnvironment(extra = {}) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', LC_ALL: 'C', ...extra }
}

/**
 * One Git command, as an argument array and never a shell. `cwd` is a directory this script made or the operator named,
 * and every path argument is one this script resolved: none of them is remote or model-supplied.
 */
function git(cwd, ...args) {
  const result = spawnSync(GIT, ['-C', cwd, ...args], // NOSONAR(S8701,S8705): absolute Git, argv array, no shell, operator-selected paths.
    { cwd, env: gitEnvironment(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${GIT} ${args.join(' ')} failed: ${(result.stderr ?? '').trim()}`)
  return result.stdout.trim()
}

// The fixture path: `fixture` with `--dir`, and nothing else. It makes a two-commit repository and prints what it made, so
// the validator lane can build an input contract with no pull request.
if (positionals.length === 1 && positionals[0] === 'fixture') {
  const dir = absolutePath(values.dir, 'dir')
  if (dir === resolve(dir, '/') || dir.length < 2) throw new Error(`--dir is not a directory this script may empty: ${dir}`)
  // The fixture's Git identity and dates are pinned, so two runs make the same commits on the same paths.
  const identity = ['-c', 'user.name=review-poc', '-c', 'user.email=review-poc@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'gpg.format=openpgp']
  rmSync(dir, { recursive: true, force: true }) // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  mkdirSync(join(dir, 'src'), { recursive: true }) // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  mkdirSync(join(dir, 'docs'), { recursive: true }) // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  git(dir, 'init', '-q', '--initial-branch=main')
  writeFileSync(join(dir, 'src/math.ts'), 'export const add = (a, b) => a + b\nexport const sub = (a, b) => a - b\n') // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  writeFileSync(join(dir, 'src/legacy.ts'), 'export const old = () => 0\n') // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  writeFileSync(join(dir, 'src/legacy-v2.ts'), 'export const older = () => 0\n') // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  writeFileSync(join(dir, 'docs/README.md'), '# fixture\n') // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  git(dir, ...identity, 'add', '-A')
  git(dir, ...identity, 'commit', '-qm', 'base', '--date', '2026-01-01T00:00:00Z')
  const base = git(dir, 'rev-parse', 'HEAD')
  writeFileSync(join(dir, 'src/math.ts'), 'export const add = (a, b) => a + b\nexport const sub = (a, b) => a / b\n') // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  rmSync(join(dir, 'src/legacy.ts')) // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  writeFileSync(join(dir, 'src/legacy-v2.ts'), 'export const older = () => 1\n') // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  writeFileSync(join(dir, 'docs/README.md'), '# fixture, reviewed\n') // NOSONAR(S8707): the fixture directory is this run's own absolute --dir, under which every name is a constant.
  git(dir, ...identity, 'add', '-A')
  git(dir, ...identity, 'commit', '-qm', 'head', '--date', '2026-01-02T00:00:00Z')
  const head = git(dir, 'rev-parse', 'HEAD')
  const remote = 'https://github.com/sandcovery/review-fixture.git'
  git(dir, 'remote', 'add', 'origin', remote)
  process.stdout.write(`${JSON.stringify({ dir, repository: 'sandcovery/review-fixture', prNumber: 1, base, head, remote,
    paths: strictDiffPaths(git(dir, 'diff', base, head)) })}\n`)
  process.exit(0)
}
if (positionals.length > 0) throw new Error(`${USAGE}\nunknown command ${positionals[0]}`)

const checkout = absolutePath(values.checkout, 'checkout')
const out = absolutePath(values.out, 'out')
const repository = values.repository ?? ''
const [owner, repositoryName, ...rest] = repository.split('/')
for (const [part, name] of [[owner, 'owner'], [repositoryName, 'repository']])
  if (part === undefined || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,99}$/.test(part) || rest.length > 0)
    throw new Error(`--repository must be owner/name, not ${JSON.stringify(repository)}`)
const prNumber = Number(values.pr)
if (String(values.pr ?? '') !== String(prNumber) || !Number.isSafeInteger(prNumber) || prNumber <= 0)
  throw new Error(`--pr must be a positive integer, not ${values.pr}`)
const base = String(values.base ?? '')
const head = String(values.head ?? '')
if (!/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(head))
  throw new Error('--base and --head must be full 40-character commit ids')
const label = String(values.label ?? '')
if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(label)) throw new Error(`--label is not an identifier: ${label}`)
// The flag/environment subset of the runtime's precedence (#299): --model, then REVIEW_MODEL, then the default. A prepare
// script never sees a deployment's `review.model` — that is a runtime setting and out of a script's reach — so a smoke run
// reproduces a deployment's model only through REVIEW_MODEL, which ranks below the setting on the runtime side.
const model = String(values.model ?? process.env.REVIEW_MODEL ?? DEFAULT_MODEL)
if (!isModelIdentifier(model)) throw new Error(`the model is not the contract's model identifier: ${model}`)

if (!statSync(checkout).isDirectory()) throw new Error(`--checkout is not a directory: ${checkout}`) // NOSONAR(S8707): the operator's own checkout.
if (git(checkout, 'rev-parse', '--is-inside-work-tree') !== 'true')
  throw new Error(`--checkout must be a Git worktree, not a bare repository: ${checkout}`)

/** The nearest existing ancestor's real path plus the rest, so a symlink cannot hide a lexical containment check. */
function realPathOf(path) {
  if (existsSync(path)) return realpathSync(path)
  const tail = [basename(path)]
  let parent = dirname(path)
  while (!existsSync(parent) && parent !== dirname(parent)) {
    tail.unshift(basename(parent))
    parent = dirname(parent)
  }
  return join(realpathSync(parent), ...tail)
}
const checkoutReal = realpathSync(checkout)
const outReal = realPathOf(out)
if (outReal === checkoutReal || outReal.startsWith(`${checkoutReal}${sep}`))
  throw new Error(`--out must not be inside --checkout: ${out}`)
if (git(checkout, 'rev-parse', 'HEAD') !== head)
  throw new Error(`the checkout is at ${git(checkout, 'rev-parse', 'HEAD')}, not the pull request's head ${head}; check it out first`)
for (const sha of [base, head])
  if (git(checkout, 'cat-file', '-t', `${sha}^{commit}`) !== 'commit') throw new Error(`the checkout does not hold the pinned commit ${sha}`)
if (git(checkout, 'cat-file', '-t', `${base}^{commit}`) === 'commit')
  try { git(checkout, 'merge-base', '--is-ancestor', base, head) }
  catch { throw new Error(`the base ${base} is not an ancestor of the head ${head}; the bundle would not hold the review's history`) }
const diff = spawnSync(GIT, ['-C', checkout, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', // NOSONAR(S8701,S8705): same absolute Git/argv boundary.
  '--src-prefix=a/', '--dst-prefix=b/', base, head], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
if (diff.status !== 0) throw new Error(`${GIT} diff failed: ${(diff.stderr ?? '').trim()}`)
const paths = strictDiffPaths(diff.stdout)
if (paths.length === 0) throw new Error('the base/head diff has no changed paths')
const remote = git(checkout, 'remote', 'get-url', 'origin')
const remoteMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote) // NOSONAR(S5850): one anchored, linear pattern.
  ?? /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote) // NOSONAR(S5850): the same, for the SSH form.
if (remoteMatch === null || `${remoteMatch[1]}/${remoteMatch[2]}`.toLowerCase() !== `${owner}/${repositoryName}`.toLowerCase())
  throw new Error(`the checkout's origin is ${remote}, not the reviewed ${repository}`)

mkdirSync(dirname(out), { recursive: true, mode: 0o700 }) // NOSONAR(S8707): the operator selected the output root.
try { mkdirSync(out, { recursive: false, mode: 0o700 }) } // NOSONAR(S8707): an empty directory under it.
catch (error) {
  if (error.code !== 'EEXIST') throw error
  if (readdirSync(out).length > 0) throw new Error(`--out must be an empty directory, but ${out} already has contents`)
}
const bundle = join(out, 'repo.bundle')
git(checkout, 'bundle', 'create', bundle, 'HEAD')
git(checkout, 'bundle', 'verify', bundle)

const engine = { name: 'pr-agent', version: CONTAINER_ENGINE_VERSION, finderModel: model }
const graph = { mode: 'build', sourceRoot: '.' }
const now = Date.now()
const keys = createDelegationKeys()
const payload = {
  schemaVersion: 1, kind: 'review.delegation/0',
  prototype: { name: 'review-micro-agent-g-spike', contract: 'review.delegation/0', status: 'draft',
    note: 'draft around the review contract; not a federation authority' },
  delegationId: `delegation-${label}`, nonce: `nonce-${label}-${head.slice(0, 12)}`, issuedAt: new Date(now - 60_000).toISOString(),
  expiresAt: new Date(now + 60 * 60_000).toISOString(), issuer: { id: 'issuer:review-poc', kind: 'person' },
  subject: { id: 'reviewer:review-poc', engine: { name: 'pr-agent', version: CONTAINER_ENGINE_VERSION, model } },
  spawn: { kind: 'review.spawn/0', parent: 'issuer:review-poc', child: 'reviewer:review-poc', createdAt: new Date(now - 60_000).toISOString() },
  scope: { repository, prNumber, baseSha: base, headSha: head, paths },
  budget: { timeoutMs: 600_000, maxTokens: 200_000 }, authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false },
  evidence: { required: [] },
}
const signed = signDelegation(payload, keys.privateKey, keys.publicKey)
const invocation = {
  schemaVersion: 1, kind: 'review.invocation/0', invocationId: `invocation-${label}`, attempt: 1,
  source: { adapter: 'review-poc' },
  target: { repository, prNumber, baseRef: base, baseSha: base, headSha: head, mergeCommitSha: null, event: 'synchronize' },
  review: { engine, graph, configDigest: `sha256:${createHash('sha256').update(canonicalJson({ engine, graph })).digest('hex')}` },
  budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
  delegation: { ref: signed.digest, authority: signed.payload.authority }, verification: { mode: 'chain', trustAnchor: 'review-poc' },
  publication: { mode: 'artifact', authority: 'review-poc' },
}
writeFileSync(join(out, 'invocation.json'), JSON.stringify(invocation), { mode: 0o600 }) // NOSONAR(S8707): a fixed name under the operator's out directory.
writeFileSync(join(out, 'delegation.json'), JSON.stringify(signed), { mode: 0o600 }) // NOSONAR(S8707): the same.
writeFileSync(join(out, 'issuer.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o600 }) // NOSONAR(S8707): the same.
const bundleDigest = createHash('sha256').update(readFileSync(bundle)).digest('hex') // NOSONAR(S8707): the file this run just wrote.
process.stdout.write(`${JSON.stringify({ dir: out, repository, prNumber, base, head, model, paths,
  bundleDigest: `sha256:${bundleDigest}` })}\n`)
