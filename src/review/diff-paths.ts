/**
 * The changed paths a unified diff declares. This is the loose form used by the review service for its own diff; a
 * trust boundary (a signed delegation or the invocation receipt) uses the strict parser in `./diff.ts` instead.
 */
export function changedPaths(diff: string): string[] {
  const kept = new Set<string>()
  for (const line of diff.split('\n')) {
    const added = /^\+\+\+ b\/(.+?)\s*$/.exec(line)
    if (added) kept.add(added[1]!)
  }
  return [...kept]
}
