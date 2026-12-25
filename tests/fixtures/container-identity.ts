/**
 * What the executing host can do for a container-profile test, measured rather than assumed.
 *
 * The CLI's container profile refuses to run as root: the image runs it as an unprivileged user, and a root caller would
 * read the provider key with more privilege than the design grants. A host that cannot drop privilege cannot exercise the
 * CLI's container success path, so that case is skipped there; the profile's own resolution is tested in-process either
 * way. A blobless bundle needs a Git that writes version 3 bundle headers.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Whether this process may run the container profile's CLI path: an unprivileged uid. */
export const unprivileged = (): boolean => (process.getuid?.() ?? 0) !== 0

/**
 * Whether a CLI that refuses root can be exercised here: the process is unprivileged, or DSH_FORCE_PRIVILEGED=1
 * asserts that it runs as the image's user elsewhere (a host or container that has already dropped privilege and cannot
 * report it as uid 0). The assertion is the operator's, never the test's.
 */
export const privilegedCli = (): boolean => unprivileged() || process.env.DSH_FORCE_PRIVILEGED === '1'

/** Whether the Git that runs here writes version 3 bundle headers, as `--filter` and `--version=3` need. */
export function bundlesV3(): boolean {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bundle-v3-'))
  try {
    execFileSync('git', ['init', '-q', join(root, 'repo')], { stdio: 'ignore' })
    const git = (...args: string[]): void => { execFileSync('git', ['-C', join(root, 'repo'), ...args], { stdio: 'ignore' }) }
    git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'one')
    try {
      git('bundle', 'create', '--version=3', join(root, 'v3.bundle'), 'HEAD')
      return true
    } catch { return false }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
