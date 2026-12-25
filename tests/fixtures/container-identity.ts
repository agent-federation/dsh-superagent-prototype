/**
 * What the executing host can do for a container-profile test, measured rather than assumed.
 *
 * The CLI's container profile refuses to run as root: the image runs it as an unprivileged user, and a root caller would
 * read the provider key with more privilege than the design grants. A host that cannot drop privilege cannot exercise the
 * CLI's container success path, so that case is skipped there; the profile's own resolution is tested in-process either
 * way. A blobless bundle needs a Git that writes version 3 bundle headers.
 *
 * The Git this file runs is an absolute path, never `PATH`: a test helper must not execute whichever `git` the ambient
 * (or unwritable) environment resolves, and the runner under test selects its Git the same way (runner.ts defaults to
 * `/usr/bin/git`, overridable only with an absolute `--git`).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The system Git, by absolute path; the same default the review runner uses. */
const GIT = '/usr/bin/git'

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
  // A host without the system Git cannot bundle at all, so the answer is no and the case that needs it is skipped.
  if (!existsSync(GIT)) return false
  const root = mkdtempSync(join(tmpdir(), 'dsh-bundle-v3-'))
  try {
    execFileSync(GIT, ['init', '-q', join(root, 'repo')], { stdio: 'ignore' })
    const git = (...args: string[]): void => { execFileSync(GIT, ['-C', join(root, 'repo'), ...args], { stdio: 'ignore' }) }
    git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'one')
    try {
      git('bundle', 'create', '--version=3', join(root, 'v3.bundle'), 'HEAD')
      return true
    } catch { return false }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
