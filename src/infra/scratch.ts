/**
 * Where a Worker's disposable files live, and who removes them (#371).
 *
 * The runtime used to let every child that makes a temporary directory take it from `os.tmpdir()`, which on a host whose
 * `/tmp` is a small tmpfs fills that tmpfs and fails every worker command with `ENOSPC` while the disk is nearly empty.
 * Scratch therefore has a root the deployment names, and one component owns each directory under it from creation to
 * removal:
 *
 * - a directory created by a run is removed when the run ends, whether it succeeded, failed or threw;
 * - a directory a crash left behind is removed by the next startup's sweep, once it is older than {@link SCRATCH_STALE_MS},
 *   so a run still in flight is never collected;
 * - a write that fails with `ENOSPC` is a health entry, so a full scratch root is reported like a stopped Source instead of
 *   killing a Worker silently.
 *
 * Every directory under the root is named `<owner>-<12 hex>`; the two names the sweep is given are the one that holds every
 * run's directory ({@link RUNS_DIRECTORY}) and the one a deployment's own command writes into ({@link COMMAND_DIRECTORY}).
 */
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/** Name, under the scratch root, of the directory holding one directory per run; the sweep never leaves this name behind. */
export const RUNS_DIRECTORY = 'runs'
/** Name, under the scratch root, of the directory a deployment's own command writes its temporary files into. */
export const COMMAND_DIRECTORY = 'command'
/** The root a deployment that names none uses: `<STATE_DIR>` itself, which the next restart's sweep also cleans. */
export const DEFAULT_SCRATCH_NAME = 'scratch'
/** How long a directory under the scratch root survives without its creator: longer than a workspace prepare command may run. */
export const SCRATCH_STALE_MS = 24 * 60 * 60_000
/** The shapes of an owner name, which becomes a directory-name prefix. */
const OWNER = /^[a-z][a-z0-9-]{0,31}$/
const ENTRY = /^([a-z][a-z0-9-]{0,31})-[0-9a-f]{12}$/

/** A scratch name that may not be used at or below `root`: absolute, escaping, empty, or the root itself. */
export const validScratchName = (name: string): boolean =>
  name === '' || (name.length <= 64 && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..')

/** Whether an error reports a filesystem that is full, as a write into a tmpfs that reached its size does. */
export const isNoSpace = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOSPC'

export interface ScratchSpec {
  /** The configured root this scratch lives under. */
  readonly root: string
  /** The directory runs create their own directories in, created on demand. */
  readonly runs: string
  /** The directory a deployment's own command hands its children as `TMPDIR`, created on demand. */
  readonly command: string
  /** The configured root must be below one of these directories, or be the root itself. */
  readonly within: (path: string) => boolean
}

/**
 * The scratch root a deployment names, or `<STATE_DIR>/scratch` when it names none, and the two directories under it.
 * @throws Error when the root is not absolute, or is named without a deployment to place it against.
 */
export function scratchOf(root: string, stateDir?: string): ScratchSpec {
  const configured = root.trim()
  const directory = configured !== '' ? configured : stateDir === undefined ? '' : join(stateDir, DEFAULT_SCRATCH_NAME)
  if (directory === '') throw new Error('The scratch root is empty and no state directory places the default one')
  if (!directory.startsWith('/')) throw new Error(`The scratch root must be an absolute path, not ${JSON.stringify(root)}`)
  return {
    root: directory, runs: join(directory, RUNS_DIRECTORY), command: join(directory, COMMAND_DIRECTORY),
    within: path => path === directory || path.startsWith(`${directory}/`),
  }
}

/** The two directory names a sweep empties; every other name under the root is read as `scratch.root`. */
export const SCRATCH_AREAS = [RUNS_DIRECTORY, COMMAND_DIRECTORY] as const

/**
 * Creates one run's directory under `runs`, named after its owner, and returns its path. The caller removes it; nothing else
 * does before the startup sweep, once it is stale.
 * @throws Error when `owner` is not a lowercase word this module can name a directory after, or the directory cannot be made.
 */
export function createScratchRun(spec: Pick<ScratchSpec, 'root' | 'runs'>, owner: string): string {
  if (!OWNER.test(owner)) throw new Error(`Invalid scratch owner ${JSON.stringify(owner)}: expected a lowercase word`)
  const name = `${owner}-${randomSuffix()}`
  const directory = join(spec.runs, name)
  try {
    mkdirSync(spec.runs, { recursive: true, mode: 0o700 })
    mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    // A full filesystem is its own error; anything else is named as what the root could not be made into, so the Ticket and
    // the health entry say the root, not only Node's words about it.
    if (isNoSpace(error)) throw new ScratchFullError(spec.root, error)
    throw new ScratchUnwritableError(spec.root, error)
  }
  return directory
}

/**
 * Removes a directory a run created, ignoring every failure: a cleanup that cannot run is what the next startup's sweep
 * removes, and it must not replace the run's own outcome with its own.
 */
export function removeScratch(directory: string): void {
  try { rmSync(directory, { recursive: true, force: true }) } catch { /* Left for the next startup's sweep. */ }
}

/**
 * Removes what a previous run left under `root`: every `runs`/`<owner>-<suffix>` and `command/<owner>-<suffix>` directory
 * whose modification time is older than `staleMs`, then the temporary entries a command that was killed at a bad moment
 * left beside them, then each area directory once it is empty.
 * @returns the names it removed, oldest first, so a startup can say what it cleaned.
 */
export function sweepScratch(root: string, staleMs = SCRATCH_STALE_MS, now = Date.now()): string[] {
  const removed: string[] = []
  let areas: string[]
  try { areas = readdirSync(root) } catch { return removed }
  for (const area of SCRATCH_AREAS) {
    if (!areas.includes(area)) continue
    const directory = join(root, area)
    let entries: string[]
    try { entries = readdirSync(directory) } catch { continue }
    let left = 0
    for (const entry of entries) {
      const path = join(directory, entry)
      let stats
      // The entry itself, never what a symbolic link points at: a dangling one left by a crash must still be swept, and a link
      // that points outside the root is removed as the link it is.
      try { stats = lstatSync(path) } catch { continue }
      // A run in flight has just created or just written its directory: only what has not changed for the whole bound goes,
      // and a symlink goes with everything else, because a run never makes one and only a crash would leave it.
      const stale = !stats.isDirectory() || now - stats.mtimeMs > staleMs
      if (!stale) { left++; continue }
      try { rmSync(path, { recursive: true, force: true }) } catch { left++; continue }
      removed.push(entry)
    }
    if (left === 0) try { rmSync(directory, { recursive: true, force: true }) } catch { left++ }
  }
  return removed
}

/** A scratch run that cannot be made: the root it belongs to is named, and a Worker's launch never dies of it silently. */
export class ScratchUnwritableError extends Error {
  constructor(readonly directory: string, readonly cause: unknown) {
    super(`The scratch root ${directory} cannot take a run directory (${(cause as { code?: string } | undefined)?.code ?? String(cause)}).`
      + ' Check that the root exists, is a directory, and is writable by the service user')
    this.name = 'ScratchUnwritableError'
  }
}

/** A scratch root that cannot take another byte: the run this refused is named, and a Worker's command never dies silently of it. */
export class ScratchFullError extends Error {
  constructor(readonly directory: string, readonly cause: unknown) {
    super(`The scratch root ${directory} is full (ENOSPC): the runtime cannot make another directory there.`
      + ' Remove what fills it, or name a larger scratch root in the deployment')
    this.name = 'ScratchFullError'
  }
}

/** 12 hexadecimal characters: the run's own, so a directory name carries no readable host fact. */
const randomSuffix = (): string => randomBytes(6).toString('hex')
