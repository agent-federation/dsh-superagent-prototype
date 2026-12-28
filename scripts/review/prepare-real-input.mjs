/**
 * Prepares one real pull request for scripts/review/real-smoke.sh (#256): a full, non-shallow git bundle, the
 * `review.invocation/0` envelope for its base/head pair, and an ephemeral signed delegation for the receipt's `chain`
 * mode. Nothing here runs an engine, reads a provider key or writes outside `--out`.
 *
 *   node scripts/review/prepare-real-input.mjs \
 *     --checkout /home/me/src/widgets --out /home/me/.cache/review-real-smoke/run-1 \
 *     --repository acme/widgets --pr 42 --base <baseSha> --head <headSha> \
 *     [--model openai/deepseek-v4.1-flash-1017] [--label real-smoke]
 *
 * The model is `--model`, then `REVIEW_MODEL`, then `openai/deepseek-v4.1-flash-1017`. That is the flag/environment subset
 * of the runtime's precedence (#299): a script cannot see a deployment's `review.model`, which is a runtime setting.
 *
 * The checkout must be at `--head` and hold both commits; the helper refuses otherwise. The bundle is created from
 * `HEAD`, so the runner's `refs/bundle/head` check names the delegated head. The provider key is not part of these
 * inputs: the launcher passes it only as the container environment.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { canonicalJson } from '../../src/packs/jcs.ts'
import { createDelegationKeys, signDelegation } from '../../src/review/delegation.ts'
import { CONTAINER_ENGINE_VERSION } from '../../src/review/engines/container-profile.ts'
import { strictDiffPaths } from '../../src/review/diff.ts'
import { isModelIdentifier } from '../../src/review/contracts.ts'

const USAGE = 'usage: prepare-real-input.mjs --checkout <abs> --out <abs> --repository <owner/name> --pr <n> --base <sha> --head <sha> [--model <name>] [--label <name>] [--git <abs>]'
/** The model a review runs on when neither `--model` nor `REVIEW_MODEL` names one. */
const DEFAULT_MODEL = 'openai/deepseek-v4.1-flash-1017'
const { values } = parseArgs({ args: process.argv.slice(2), allowPositionals: false, options: {
  checkout: { type: 'string' }, out: { type: 'string' }, repository: { type: 'string' }, pr: { type: 'string' },
  base: { type: 'string' }, head: { type: 'string' }, model: { type: 'string' },
  label: { type: 'string', default: 'real-smoke' }, git: { type: 'string' }, help: { type: 'boolean', default: false } } })
if (values.help === true) { process.stdout.write(`${USAGE}\n`); process.exit(0) }
for (const name of ['checkout', 'out', 'repository', 'pr', 'base', 'head']) {
  if (values[name] === undefined || String(values[name]).length === 0) throw new Error(`${USAGE}\n--${name} is required`)
}
const absolute = (value, name) => {
  if (!isAbsolute(value)) throw new Error(`--${name} must be an absolute path, not ${value}`)
  return resolve(value)
}
const checkout = absolute(values.checkout, 'checkout')
const out = absolute(values.out, 'out')
if (!values.repository.includes('/') || values.repository.split('/').length !== 2)
  throw new Error('--repository must be owner/name')
const [owner, repositoryName] = values.repository.split('/')
for (const [part, name] of [[owner, 'owner'], [repositoryName, 'repository']])
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,99}$/.test(part)) throw new Error(`--repository ${name} is not an identifier: ${part}`)
const prNumber = Number(values.pr)
if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new Error(`--pr must be a positive integer, not ${values.pr}`)
const base = String(values.base)
const head = String(values.head)
if (!/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(head))
  throw new Error('--base and --head must be full 40-character commit ids')
const label = String(values.label)
if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(label)) throw new Error(`--label is not an identifier: ${label}`)
// The flag/environment subset of the runtime's precedence (#299): --model, then REVIEW_MODEL, then the default. A prepare
// script never sees a deployment's `review.model` — that is a runtime setting and out of a script's reach — so a smoke run
// reproduces a deployment's model only through REVIEW_MODEL, which ranks below the setting on the runtime side.
const model = String(values.model ?? process.env.REVIEW_MODEL ?? DEFAULT_MODEL)
if (!isModelIdentifier(model)) throw new Error(`the model is not the contract's model identifier: ${model}`)
const GIT = values.git === undefined ? '/usr/bin/git' : absolute(values.git, 'git')

const git = (cwd, ...args) => {
  const result = spawnSync(GIT, ['-C', cwd, ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, // NOSONAR(S8701,S8705): absolute operator Git, argv array, no shell, no model input.
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${GIT} ${args.join(' ')} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

if (!statSync(checkout).isDirectory()) throw new Error(`--checkout is not a directory: ${checkout}`) // NOSONAR(S8707): the checkout is the operator's own absolute path, not remote or model input.
if (git(checkout, 'rev-parse', '--is-inside-work-tree') !== 'true')
  throw new Error(`--checkout must be a Git worktree, not a bare repository: ${checkout}`)
// Resolve the nearest existing ancestor so a symlinked checkout or output path cannot hide a lexical containment.
function realPathOf(path) {
  if (existsSync(path)) return realpathSync(path)
  const rest = [basename(path)]
  let parent = dirname(path)
  while (!existsSync(parent) && parent !== dirname(parent)) {
    rest.unshift(basename(parent))
    parent = dirname(parent)
  }
  return join(realpathSync(parent), ...rest)
}
const checkoutReal = realpathSync(checkout)
const outReal = realPathOf(out)
if (outReal === checkoutReal || outReal.startsWith(`${checkoutReal}${sep}`))
  throw new Error(`--out must not be inside --checkout: ${out}`)
if (git(checkout, 'rev-parse', 'HEAD') !== head)
  throw new Error(`the checkout is not at the delegated head ${head}; check it out before preparing the smoke (git -C ${checkout} checkout ${head})`)
for (const sha of [base, head]) {
  if (git(checkout, 'cat-file', '-t', `${sha}^{commit}`) !== 'commit') throw new Error(`the checkout does not hold the pinned commit ${sha}`)
}
try { git(checkout, 'merge-base', '--is-ancestor', base, head) }
catch { throw new Error(`the base ${base} is not an ancestor of the head ${head}; the bundle would not hold the review's history`) }
const diff = spawnSync(GIT, ['-C', checkout, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', // NOSONAR(S8701,S8705): same absolute Git/argv boundary; base/head are validated ids.
  '--src-prefix=a/', '--dst-prefix=b/', base, head], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
if (diff.status !== 0) throw new Error(`${GIT} diff failed: ${diff.stderr.trim()}`)
const paths = strictDiffPaths(diff.stdout)
if (paths.length === 0) throw new Error('the base/head diff has no changed paths')

const remote = git(checkout, 'remote', 'get-url', 'origin')
const remoteMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote)
  ?? /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote)
if (!remoteMatch || `${remoteMatch[1]}/${remoteMatch[2]}`.toLowerCase() !== `${owner}/${repositoryName}`.toLowerCase())
  throw new Error(`the checkout's origin is ${remote}, not the delegated ${values.repository}`)

mkdirSync(dirname(out), { recursive: true, mode: 0o700 }) // NOSONAR(S8707): the operator selected the output root; no model names a path.
try { mkdirSync(out, { recursive: false, mode: 0o700 }) } // NOSONAR(S8707): an empty directory under that operator-selected root.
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
  delegationId: `delegation-${label}`, nonce: `nonce-${label}`, issuedAt: new Date(now - 60_000).toISOString(),
  expiresAt: new Date(now + 60 * 60_000).toISOString(), issuer: { id: 'issuer:real-smoke', kind: 'person' },
  subject: { id: 'reviewer:real-smoke', engine: { name: 'pr-agent', version: CONTAINER_ENGINE_VERSION, model } },
  spawn: { kind: 'review.spawn/0', parent: 'issuer:real-smoke', child: 'reviewer:real-smoke', createdAt: new Date(now - 60_000).toISOString() },
  scope: { repository: values.repository, prNumber, baseSha: base, headSha: head, paths },
  budget: { timeoutMs: 600_000, maxTokens: 200_000 }, authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false },
  evidence: { required: [] },
}
const signed = signDelegation(payload, keys.privateKey, keys.publicKey)
const invocation = {
  schemaVersion: 1, kind: 'review.invocation/0', invocationId: `invocation-${label}`, attempt: 1,
  source: { adapter: 'real-smoke' },
  target: { repository: values.repository, prNumber, baseRef: base, baseSha: base, headSha: head, mergeCommitSha: null, event: 'opened' },
  review: { engine, graph, configDigest: `sha256:${createHash('sha256').update(canonicalJson({ engine, graph })).digest('hex')}` },
  budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
  delegation: { ref: signed.digest, authority: signed.payload.authority }, verification: { mode: 'chain', trustAnchor: 'real-smoke' },
  publication: { mode: 'artifact', authority: 'real-smoke' },
}
writeFileSync(join(out, 'invocation.json'), JSON.stringify(invocation), { mode: 0o600 }) // NOSONAR(S8707): fixed file name under the operator's out directory.
writeFileSync(join(out, 'delegation.json'), JSON.stringify(signed), { mode: 0o600 }) // NOSONAR(S8707): fixed file name under the operator's out directory.
writeFileSync(join(out, 'issuer.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o600 }) // NOSONAR(S8707): fixed file name under the operator's out directory.
const bundleDigest = createHash('sha256').update(readFileSync(bundle)).digest('hex') // NOSONAR(S8707): the bundle is the fixed file this run just wrote under out.
process.stdout.write(`${JSON.stringify({ dir: out, repository: values.repository, prNumber, base, head, model, paths,
  bundleDigest: `sha256:${bundleDigest}` })}\n`)
