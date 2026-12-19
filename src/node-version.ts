/** The Node version range this plugin runs in, matching DSH 0.3.0's own engines declaration. */
export const SUPPORTED_NODE = '^24.22.3 || >=26.13.1'

/** Whether a dotted Node version is inside {@link SUPPORTED_NODE}: 24 from 24.22.3, or any 26 from 26.13.1 up. */
export function nodeSupported(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return false
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number]
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3)
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1)
  return major > 26
}

/** Refuse to start on a Node version DSH 0.3.0 does not support, instead of failing later at runtime. */
export function assertNodeVersion(version = process.versions.node): void {
  if (!nodeSupported(version))
    throw new Error(`dsh-superagent requires Node ${SUPPORTED_NODE}; this process runs Node ${version}`)
}
