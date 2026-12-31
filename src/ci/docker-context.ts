/**
 * The Worker image's build context (issue #200). The first fixture release reached the U15 Docker build and failed because
 * `scripts/broker/Dockerfile` copied `package.json` and the lockfile into `/opt/pnpm-warm` but not the tracked
 * `.p0-package/...tgz` the lockfile then named as a `file:` dependency (#196/#197; #384 moved that package to the registry). The `check` jobs run from the checkout and
 * never build the image, so the mistake was invisible until a release run spent its time on it.
 *
 * This module is the static half of the guard that now catches it at the pull request. It answers one question without
 * Docker: is every `file:` dependency the lockfile resolves inside what the Dockerfile COPYs into its context? The
 * Dockerfile's COPY set is part of the image, not a convenience: a path it does not copy does not exist during the warm
 * `pnpm install`, whatever it resolves to on the build host. `scripts/verify-docker-context.ts` runs it in CI, before the
 * smoke build, so a regression fails in seconds with the path named instead of during a release.
 *
 * The Dockerfile is read fail-closed: a `COPY` form the reader does not understand is an error, not a path it skipped.
 */

/** One `file:` dependency of the lockfile, with the lockfile line that names it. */
export interface FileDependency {
  /** Whether it is declared by `package.json` (a `specifier:` entry) or only resolved by the lockfile (a `tarball:` entry). */
  kind: 'specifier' | 'tarball'
  /** The path as written after `file:`, with `./` and `../` removed. */
  path: string
  /** The 1-based line of the lockfile entry that names it. */
  line: number
}

/** What a `COPY` of `scripts/broker/Dockerfile` copies: repository paths into the image, which is the context the build sees. */
export interface CopyRule {
  /** The source paths as written, relative to the context (the repository root). */
  sources: string[]
  /** The destination inside the image, for a message. */
  destination: string
  /** The 1-based line of the `COPY` instruction. */
  line: number
}

/** A fact about one `file:` dependency: where it is declared or resolved, and whether the Dockerfile copies it. */
export interface ContextCheck {
  dependency: FileDependency
  /** The `COPY` instruction that brings the path into the context, when one does. */
  coveredBy: CopyRule | null
  /** Why it is not covered, in one sentence a person can act on; `null` when it is. */
  problem: string | null
}

/** Every `file:` dependency of a lockfile, in file order, one entry per lockfile line. */
export function readFileDependencies(lockfile: string): FileDependency[] {
  const dependencies: FileDependency[] = []
  const lines = lockfile.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    // A `specifier: file:...` line is what `package.json` declares; a `tarball: file:...` line is what the resolution read.
    // Both are read, so a lockfile that resolves a path its specifier no longer names is caught as well.
    for (const match of line.matchAll(/\b(specifier|tarball):\s*'?file:([^,}'"]+)/g)) {
      dependencies.push({ kind: match[1] as FileDependency['kind'], path: normalizeDependencyPath(match[2] ?? ''), line: index + 1 })
    }
  }
  return dependencies
}

/**
 * A `file:` path as a context path: no `./` prefix and no trailing slash. A `..` is kept as written, so a path that escapes
 * the repository never matches a COPY source and is refused rather than normalised into one that matches.
 */
export function normalizeDependencyPath(path: string): string {
  let normalized = path.trim()
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  return normalized
}

/**
 * The `COPY` instructions of a Dockerfile, in file order. Instruction continuations (`\` at the end of a line) are joined,
 * `--flag=value` options are dropped, and the last argument is the destination. A `COPY --from=<stage>` reads files an earlier
 * stage wrote rather than the repository, and a `COPY` before the first `FROM` has no stage to belong to: neither is a context
 * path, and both are skipped.
 */
export function readCopyRules(dockerfile: string): CopyRule[] {
  const rules: CopyRule[] = []
  const instructions = joinContinuations(dockerfile)
  let stage = 0
  for (const instruction of instructions) {
    const words = instruction.text.split(/\s+/).filter(word => word !== '')
    const keyword = (words[0] ?? '').toUpperCase()
    if (keyword === 'FROM') { stage += 1; continue }
    if (keyword !== 'COPY' || stage === 0) continue
    const args = words.slice(1).filter(word => !word.startsWith('--'))
    // A `COPY --from=<stage or image>` copies from elsewhere; without `--from` the sources are context paths.
    if (words.slice(1).some(word => /^--from=/.test(word))) continue
    const sources = args.slice(0, -1)
    const destination = args[args.length - 1] ?? ''
    if (sources.length === 0 || destination === '') throw new Error(`scripts/broker/Dockerfile:${instruction.line}: a COPY with no source or destination cannot be read`)
    // A `COPY` from a URL fetches over the network at build time, which no path in this repository covers: read it as an error.
    const url = sources.find(source => /^https?:\/\//.test(source))
    if (url !== undefined) throw new Error(`scripts/broker/Dockerfile:${instruction.line}: COPY from a URL is not a context path: ${url}`)
    rules.push({ sources: sources.map(normalizeDependencyPath), destination, line: instruction.line })
  }
  return rules
}

/** Dockerfile instructions with their continuations joined, each with the line its first word sits on. */
function joinContinuations(text: string): { text: string; line: number }[] {
  const instructions: { text: string; line: number }[] = []
  let current = ''
  let start = 1
  let inContinuation = false
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(/\r$/, '')
    if (!inContinuation && (line.trim() === '' || line.trimStart().startsWith('#'))) return
    const continued = /\\\s*$/.test(line)
    const part = line.replace(/\\\s*$/, '')
    if (!inContinuation) { current = ''; start = index + 1 }
    current += ` ${part.trim()}`
    inContinuation = continued
    if (!continued) { if (current.trim() !== '') instructions.push({ text: current.trim(), line: start }); current = '' }
  })
  if (current.trim() !== '') instructions.push({ text: current.trim(), line: start })
  return instructions
}

/**
 * Whether a COPY source brings `path` into the context: the path itself, or a directory it lies in. The comparison is on path
 * segments, so `.p0-package` covers `.p0-package/a.tgz` but not `.p0-package-2/a.tgz`.
 */
export function covers(source: string, path: string): boolean {
  if (source === path) return true
  return source !== '' && path.startsWith(`${source}/`)
}

/** One check per `file:` dependency: covered by which COPY, or why not. */
export function checkDockerContext(lockfile: string, dockerfile: string): ContextCheck[] {
  const rules = readCopyRules(dockerfile)
  return readFileDependencies(lockfile).map((dependency) => {
    const rule = rules.find(candidate => candidate.sources.some(source => covers(source, dependency.path))) ?? null
    return { dependency, coveredBy: rule, problem: rule === null ? notCovered(dependency) : null }
  })
}

/** Why a `file:` path the Dockerfile does not copy makes the warm install fail, in one sentence. */
function notCovered(dependency: FileDependency): string {
  const how = dependency.kind === 'specifier' ? 'package.json declares it as a file: dependency' : 'the lockfile resolves it'
  return `${how} (pnpm-lock.yaml:${dependency.line}) but the Dockerfile copies no source covering ${dependency.path}, so the warm pnpm install in the image cannot read it`
}
