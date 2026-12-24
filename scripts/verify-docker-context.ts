#!/usr/bin/env node
/**
 * The static half of the Worker-image smoke of issue #200: every `file:` dependency `pnpm-lock.yaml` resolves must be inside
 * what `scripts/broker/Dockerfile` COPYs, because the image's warm `pnpm install` reads only what was copied. The first
 * fixture release failed on exactly this — the tracked `.p0-package` tarball was absent from the context (#196/#197) — and
 * the build smoke catches it only after `pnpm install`, `pnpm build` and the image's first layers; this check names the path
 * in the first seconds of the run.
 *
 *   node scripts/verify-docker-context.ts [--lockfile <path>] [--dockerfile <path>] [--json]
 *
 * The paths are relative to the working directory, which must be the repository root. Exit status: 0 every dependency is
 * copied, 1 a dependency is not (each one names the lockfile line and the path, on stderr), 2 bad invocation or an unreadable
 * file. A Dockerfile with no `COPY` at all is refused too: the guard reads nothing rather than passing silence.
 */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { checkDockerContext, readCopyRules } from '../src/ci/docker-context.ts'

const USAGE = 'usage: verify-docker-context.ts [--lockfile <path>] [--dockerfile <path>] [--json]'

/** True when `path` is the root or lies under it: the guard only reads files inside the checkout it runs in. */
function insideRoot(root: string, path: string): boolean {
  const relativePath = relative(root, path)
  return relativePath === '' || (!relativePath.startsWith(`..${sep}`) && relativePath !== '..' && !isAbsolute(relativePath))
}

export function main(argv: readonly string[]): number {
  let values: Record<string, unknown>
  try {
    ({ values } = parseArgs({ args: [...argv], allowPositionals: false, options: {
      lockfile: { type: 'string', default: 'pnpm-lock.yaml' },
      dockerfile: { type: 'string', default: 'scripts/broker/Dockerfile' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    } }))
  } catch (error) {
    process.stderr.write(`verify-docker-context: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`)
    return 2
  }
  if (values.help === true) { process.stdout.write(`${USAGE}\n`); return 0 }
  const root = process.cwd()
  const lockfile = resolve(root, String(values.lockfile))
  const dockerfile = resolve(root, String(values.dockerfile))
  if (![lockfile, dockerfile].every(path => insideRoot(root, path))) {
    process.stderr.write('verify-docker-context: --lockfile and --dockerfile must stay inside the checkout\n')
    return 2
  }
  for (const path of [lockfile, dockerfile]) {
    if (!existsSync(path)) { process.stderr.write(`verify-docker-context: ${relative(process.cwd(), path) || path} does not exist\n`); return 2 }
  }
  // NOSONAR: both paths are resolved and constrained by insideRoot above; this CLI's caller is the operator/CI, not LLM input.
  const lockfileText = readFileSync(lockfile, 'utf8') // NOSONAR
  const dockerfileText = readFileSync(dockerfile, 'utf8') // NOSONAR
  if (readCopyRules(dockerfileText).length === 0) {
    process.stderr.write(`verify-docker-context: ${relative(process.cwd(), dockerfile)} COPYs nothing from the context: the guard reads nothing rather than passing silence\n`)
    return 2
  }
  const checks = checkDockerContext(lockfileText, dockerfileText)
  const refusals = checks.filter(check => check.problem !== null)
  if (values.json === true) {
    process.stdout.write(`${JSON.stringify({ checked: checks.length, refusals: refusals.map(({ dependency, problem }) => ({ ...dependency, problem })) }, null, 2)}\n`)
  } else if (refusals.length === 0) {
    const paths = [...new Set(checks.map(check => check.dependency.path))]
    process.stdout.write(`verify-docker-context: ${paths.length} file: dependenc${paths.length === 1 ? 'y' : 'ies'} copied into the image context (${paths.join(', ')})\n`)
  } else {
    for (const { dependency, problem } of refusals) {
      process.stderr.write(`::error file=${relative(process.cwd(), lockfile).split(sep).join('/')},line=${dependency.line}::${problem}\n`)
    }
    process.stderr.write(`verify-docker-context: ${refusals.length} of ${checks.length} file: dependenc${checks.length === 1 ? 'y' : 'ies'} not in the image context\n`)
  }
  return refusals.length === 0 ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
