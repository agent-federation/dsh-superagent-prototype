/**
 * Strict changed-path parser for the G-spike (#221).
 *
 * `changedPaths` in `src/review/service.ts` collects every `+++ b/<path>` line. That is sufficient for a clean Git diff,
 * but it lets a stray `+++ b/src/smuggled.ts` line widen the reviewed scope. The spike's delegation is a trust boundary,
 * so it reads the `diff --git a/<path> b/<path>` headers and rejects a `+++` path that no header declared.
 *
 * Renames are refused here: a rename has different old and new names, and the spike has no review semantics for it yet.
 */
import { isRepositoryPath } from './contracts.ts'

/** A diff whose path set cannot be trusted as a scope. */
export class DiffScopeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DiffScopeError'
  }
}

/** The declared paths of a unified diff, rejecting stray `+++` paths and malformed headers. */
export function strictDiffPaths(diff: string): string[] {
  const declared = new Set<string>()
  const plusPaths = new Set<string>()
  for (const line of diff.split('\n')) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
    if (header) {
      const [, left, right] = header
      if (left === undefined || right === undefined) throw new DiffScopeError('the diff has a malformed file header')
      if (left !== right) throw new DiffScopeError(`a rename (${left} -> ${right}) is not supported by this spike`)
      if (!isRepositoryPath(right)) throw new DiffScopeError(`the diff declares a non-repository path: ${right}`)
      declared.add(right)
      continue
    }
    if (line.startsWith('+++ b/')) {
      const path = line.slice('+++ b/'.length).trimEnd()
      if (path.length === 0) throw new DiffScopeError('the diff has an empty +++ path')
      if (!isRepositoryPath(path)) throw new DiffScopeError(`the diff names a non-repository path: ${path}`)
      plusPaths.add(path)
    }
  }
  const stray = [...plusPaths].filter(path => !declared.has(path))
  if (stray.length) throw new DiffScopeError(`the diff has +++ paths with no diff --git header: ${stray.join(', ')}`)
  if (declared.size === 0) throw new DiffScopeError('the diff declares no changed path')
  return [...declared].sort((left, right) => left.localeCompare(right))
}
