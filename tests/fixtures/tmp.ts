/**
 * Where the suite's disposable files live, and who removes them (#378).
 *
 * Every spec that needed a directory took it from `os.tmpdir()`, and some never removed it: a `pnpm test` on a host whose `/tmp` is
 * a small tmpfs left hundreds of stores behind, and a Worker running the suite filled that tmpfs the way the runtime did before
 * #371. The suite therefore has a root of its own, with the one guarantee the runtime's scratch root keeps:
 *
 * - the root lives inside the checkout, `.tmp/tests/<pid>-<start>`, so no run of the suite writes into the host's `/tmp` whatever
 *   the machine mounts there, and `.gitignore` ignores it — except the socket directories {@link socketDir} makes, which are too
 *   long to live there (see {@link SOCKET_ROOTS_DIRECTORY});
 * - {@link tempDir} makes a directory under it, named after the spec that asks, and the root is exported as `TMPDIR` for the time
 *   it exists, so the git children the specs start write there too;
 * - a run removes its own root when it ends, a failing suite included (the Vite plugin in `vitest.config.ts`, which makes it and
 *   removes it);
 * - a run that a signal, a crash or `SIGKILL` ends leaves its root, and the next run removes every root that has not changed for
 *   {@link SWEEP_AGE_MS} before it makes its own — {@link sweepRoots}, the same age bound `scratch.sweepScratch` keeps.
 *
 * No signal is trapped: `SIGKILL` cannot be caught, so a promise that a killed run cleans up after itself would be a promise about
 * signals the suite does not control. What a killed run leaves is bounded by age instead, and removed by the run after it.
 *
 * Import the root from here and create nothing outside it: a spec that calls `os.tmpdir()` itself is the leak this replaces, and
 * `tests/tmp-root.spec.ts` fails when one does.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The host's temporary directory, read before this module exports the run's root as `TMPDIR`: `os.tmpdir()` follows `TMPDIR`, and
 * after the first spec runs it names the suite's own root, far too deep for a socket path. The run that starts the test processes
 * reads `os.tmpdir()` in the Vite config, before any root exists, and passes it as `DSH_SUITE_HOST_TMPDIR`; a process the suite
 * starts itself reads it here, while its own `TMPDIR` is still the host's.
 */
const HOST_TMPDIR = process.env.DSH_SUITE_HOST_TMPDIR?.trim() || tmpdir()

/** The checkout a run reads, which holds the root. */
export const CHECKOUT = fileURLToPath(new URL('../..', import.meta.url))
/** The directory roots are made in: inside the checkout, so no run depends on the host's `/tmp` at all. */
export const ROOTS_DIRECTORY = join(CHECKOUT, '.tmp', 'tests')
/**
 * Where a run's socket directories are made: a socket path is a `sun_path` of {@link SOCKET_PATH_MAX} bytes, and the checkout's root
 * is too long for the names the sandbox gives its control sockets, so this is the one thing of the suite that is not under the
 * checkout. The system's temporary directory is the only place every machine offers that is that short, and the deployment itself
 * puts its own sockets under `/run/user/<uid>` for the same reason. Each run makes a directory of its own under it, `0700`, so a
 * spec's socket sits in a directory that only this run's user can enter, create in or replace.
 */
export const SOCKET_ROOTS_DIRECTORY = join(HOST_TMPDIR, 'dsh-tests')

/** How long an abandoned root survives: longer than any run of the suite takes, so a run still going is never swept. */
export const SWEEP_AGE_MS = 60 * 60_000
/** How many bytes a socket path may hold, including its terminating NUL: the kernel's `sun_path` bound. */
export const SOCKET_PATH_MAX = 107
/** The name a root carries, `<pid>-<start>`: the process that made it, and when it started making it. */
const ROOT = /^(\d+)-(\d{1,16})$/

/** Where a test process's root is placed. */
export interface TempLocation {
  /** The directory every root is made in. */
  readonly parent: string
  /** The root this process's run named in `TMPDIR`, or `undefined` when it named none (a plain `node`, not the suite). */
  readonly named: string | undefined
}

/** Reads where a test process's root belongs, without making it. */
export function tempLocation(env: Record<string, string | undefined> = process.env): TempLocation {
  const named = env.TMPDIR?.trim()
  // A `TMPDIR` the run made points into the suite's own roots; one exported by a shell is left alone, and the placeholder a
  // deployment sets for its own children (`/tmp` on a machine that mounts it) never places a suite's root. `resolve` compares the
  // paths the way this platform writes them, so a directory the suite made is recognised on Windows too.
  const within = named === undefined || named === '' ? undefined : relative(join(CHECKOUT, '.tmp'), resolve(named))
  const own = within !== undefined && !within.startsWith('..') && !isAbsolute(within)
  return { parent: ROOTS_DIRECTORY, named: own ? named : undefined }
}

/**
 * The short root a unix socket's directory is made under, `<pid>-<start>` like the checkout's root: a socket path is a `sun_path` of
 * {@link SOCKET_PATH_MAX} bytes, and the checkout's own root is longer than that for the names the sandbox gives its sockets.
 */
export const socketRootOf = (env: Record<string, string | undefined> = process.env): string => {
  // The run's name is what its root is called; the root itself is far too long to sit on a socket path.
  const named = tempLocation(env).named
  return join(SOCKET_ROOTS_DIRECTORY, named === undefined ? `${process.pid}-${Date.now()}` : basename(named))
}

/**
 * The directory a spec makes its unix sockets in, and no other: the run's own short socket root, and a subdirectory named after the
 * spec as far as the kernel's path bound allows. It is created empty and `0700` for this user and no other, so nothing outside this
 * run can enter it, create in it, or replace a socket in it.
 * @param prefix - the spec's name, which names the subdirectory.
 */
export function socketDir(prefix: string): string {
  const root = socketRootOf()
  // The run's own directory: never an earlier run's, so nothing an attacker could have written there is reused, and `0700` so that
  // whatever the machine's temporary directory allows, only this user can enter it.
  const fresh = !existsSync(root)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const stats = statSync(root)
  if (stats.uid !== process.getuid?.() || (stats.mode & 0o077) !== 0) {
    throw new Error(`The suite's socket root ${root} is not a directory this user owns alone`)
  }
  // A name this run makes in that directory, and only on the first use: a socket needs the path to stay short.
  const directory = join(root, directoryName(prefix))
  if (fresh || !existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 })
  return directory
}

/** The root the run made for this test process: its `TMPDIR`, made by the process that started it. */
export function temporaryRoot(env: Record<string, string | undefined> = process.env): string {
  const directory = tempLocation(env).named
  if (directory === undefined) throw new Error('The suite has no temporary root: its run did not make one')
  return directory
}

/**
 * A new directory under the test process's root, named after the invoking spec (`sources.spec.ts` asks for `sources-<random>`), so
 * a leaked directory names the spec that caused it. The run removes it with the root; a spec may remove it earlier through
 * {@link temporary}, and a spec that only reads it need not remove it at all.
 */
export function tempDir(prefix?: string): string {
  return mkdtempSync(join(temporaryRoot(), `${directoryName(prefix ?? callerName())}-`))
}

/**
 * A prefix as the directory name it becomes: `sources` for `sources.spec.ts`, and otherwise what the caller passed, kept as it is —
 * a spec that checks how the deployment quotes a path with a space in it makes a directory with a space in its name.
 */
const directoryName = (name: string): string => (name.replace(/\.spec\.[cm]?tsx?$/, '').replace(/[/\\]/g, '-').toLowerCase() || '-')

/**
 * `tempRoot(prefix)` as a function of a prefix given later, for a helper the specs call with their own name
 * (`tempRoot('sources')`, `tempRoot(prefix)`): the directory it makes is a {@link tempDir}, removed with the root.
 */
export const tempRoot = (prefix: string): string => tempDir(prefix)

/**
 * A directory tied to a narrower window than the process: `temporary(prefix)` makes one, and the returned `remove` deletes it.
 * Vitest calls every `afterEach`/`afterAll` a spec registers, whether the spec passed, failed or threw, so a spec that removes in
 * those hooks cannot leak what a failing spec created.
 */
export function temporary(prefix?: string): { directory: string; remove: () => void } {
  const directory = tempDir(prefix)
  return { directory, remove: () => { try { rmSync(directory, { recursive: true, force: true }) } catch { /* Removed with the root. */ } } }
}

/** Everything a directory holds, recursively, so a spec asserts what it left rather than the directories it expected. */
export function entriesOf(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { recursive: true }).map(String).sort()
}

/** The process that made a root, as its name reads, or `undefined` for a name that is not a root's. */
export function rootOwnerOf(name: string): number | undefined {
  const match = ROOT.exec(name)
  return match === null ? undefined : Number(match[1])
}

/** Whether a process with `pid` is one this host still runs, which is every root the sweep must leave alone. */
function isAlive(pid: number): boolean {
  if (pid === process.pid) return true
  // Any throw means the process is not one this user may signal; a thrown value that is not an object carries no code at all.
  try { process.kill(pid, 0); return true } catch (error) { return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EPERM' }
}

/**
 * Removes the roots that runs ended without removing left behind: under `parent`, every `<pid>-<start>` whose process is gone and
 * that has not changed for `ageMs`. A live process's root is never touched, so concurrent runs keep theirs, and the age bound is
 * what keeps one whose dead pid an unrelated process now has: only a root nobody has written to for the whole bound goes.
 * @returns the roots it removed, so a run can say what it cleaned.
 */
export function sweepRoots(parent: string = ROOTS_DIRECTORY, ageMs: number = SWEEP_AGE_MS, now = Date.now()): string[] {
  const removed: string[] = []
  let names: string[]
  try { names = readdirSync(parent) } catch { return removed }
  for (const name of names) {
    const pid = rootOwnerOf(name)
    if (pid === undefined || isAlive(pid)) continue
    const path = join(parent, name)
    try {
      const stats = statSync(path)
      if (!stats.isDirectory() || now - stats.mtimeMs <= ageMs) continue
      rmSync(path, { recursive: true, force: true })
    } catch { continue }
    removed.push(name)
  }
  return removed
}

/**
 * Makes this run's root, `<pid>-<start>`, and exports it as `TMPDIR` so the children the suite starts write into it. Used by the run
 * that starts the test processes (the plugin in `vitest.config.ts`), never by a spec.
 * @returns the root it made, and a `remove` that removes it again.
 */
export function makeRoot(env: Record<string, string | undefined> = process.env): { root: string; remove: () => void } {
  mkdirSync(ROOTS_DIRECTORY, { recursive: true, mode: 0o700 })
  const root = join(ROOTS_DIRECTORY, `${process.pid}-${Date.now()}`)
  mkdirSync(root, { mode: 0o700 })
  env.TMPDIR = root
  // The run's socket root shares the name, so both carry the same owner and age and are swept together.
  const sockets = join(SOCKET_ROOTS_DIRECTORY, basename(root))
  return {
    root,
    remove: () => {
      for (const path of [root, sockets]) try { rmSync(path, { recursive: true, force: true }) } catch { /* The next run's sweep removes it. */ }
    },
  }
}

/** The spec that called into this module, `sources` for `tests/sources.spec.ts`, or `test` for a file that is not a spec. */
function callerName(): string {
  // A stack frame names the file this platform's way, with `/` or `\\` before `tests`.
  const file = new Error().stack?.split('\n').find(line => /[\\/]tests[\\/]/.test(line) && !/[\\/]tests[\\/]fixtures[\\/]tmp\./.test(line))
  // The file name, not the directory names around it: the last path segment, then the `:line:column` a stack frame appends. Both
  // are read without a pattern, so nothing can backtrack over a long frame.
  const segment = (file ?? '').split(/[\\/]/).pop() ?? ''
  const name = segment.slice(0, segment.indexOf(':') === -1 ? undefined : segment.indexOf(':'))
  return /\.spec\.[cm]?tsx?$/.test(name) ? name : 'test'
}
