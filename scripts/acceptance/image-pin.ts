/**
 * Image reference validation shared by the C-2 acceptance CLI and its tests.
 * Kept separate from c2-cli.ts so tests do not have to load the whole plugin graph.
 */
/** True when an image reference is pinned by an immutable sha256 digest (never a mutable tag). */
export function isDigestPinnedImage(reference: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$/.test(reference)
}
