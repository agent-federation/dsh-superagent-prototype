/**
 * The suite's temporary root (#378): it lives inside the checkout rather than in the host's `/tmp`, a run removes its own root
 * whether its specs passed or failed, a root a run ended without removing is swept once it is older than the bound, a spec that
 * asks for a store leaves the root as empty as it found it, and no spec takes a directory from `os.tmpdir()` again.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, utimesSync } from 'node:fs'
import { glob } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { CHECKOUT, entriesOf, ROOTS_DIRECTORY, rootOwnerOf, SWEEP_AGE_MS, sweepRoots, tempDir, tempLocation, temporary, temporaryRoot }
  from './fixtures/tmp.ts'
import { Store } from '../src/app/store.ts'

// The CLI itself, not node_modules/.bin's shell wrapper: a signal sent to the wrapper leaves the run it started going.
const VITEST = join(import.meta.dirname, '..', 'node_modules', 'vitest', 'vitest.mjs')
const REPOSITORY = join(import.meta.dirname, '..')

/** The fixture specs as one run, waited for, and what it left under the roots directory besides its own root. */
function run(spec: string): { status: number | null; left: string[] } {
  const before = new Set(readdirSync(ROOTS_DIRECTORY))
  try {
    const result = spawnSync(process.execPath, [VITEST, 'run', `tests/tmp-run/${spec}`, '--maxWorkers=1', '--reporter=dot'], {
      cwd: REPOSITORY, encoding: 'utf8', timeout: 120_000,
    })
    return { status: result.status, left: readdirSync(ROOTS_DIRECTORY).filter(name => !before.has(name)) }
  } finally {
    for (const name of readdirSync(ROOTS_DIRECTORY)) if (!before.has(name)) rmSync(join(ROOTS_DIRECTORY, name), { recursive: true, force: true })
  }
}

describe('the root the suite uses', () => {
  it('lives inside the checkout, never os.tmpdir(), whatever TMPDIR the run inherits', () => {
    expect(tempLocation({})).toEqual({ parent: ROOTS_DIRECTORY, named: undefined })
    // A shell's /tmp, or a machine's tmpfs placeholder, does not place the suite's root.
    expect(tempLocation({ TMPDIR: '/tmp' }).parent).toBe(ROOTS_DIRECTORY)
    // The root's own parent does, because a run made it.
    expect(tempLocation({ TMPDIR: join(CHECKOUT, '.tmp') }).parent).toBe(ROOTS_DIRECTORY)
    const root = temporaryRoot()
    // The root is the checkout's, not the host's: `tmpdir()` reads TMPDIR, which this run set to the root itself.
    expect(root.startsWith(join(CHECKOUT, '.tmp', 'tests') + '/')).toBe(true)
    expect(() => temporaryRoot({})).toThrow('did not make one')
    // One root per run, made by the CLI that runs the suite: every test process it forks shares it.
    expect(rootOwnerOf(basename(root))).toBeGreaterThan(0)
    expect(rootOwnerOf('not-a-root')).toBeUndefined()
    // The run exports it, so the git children the specs start write there rather than in the host's /tmp.
    expect(process.env.TMPDIR).toBe(root)
  })

  it('gives a spec a directory under the root, named after the spec, and leaves nothing behind once the spec is done', () => {
    // Only this test's own directories: the run shares its root with every other spec, which may be making one at this moment.
    const before = entriesOf(temporaryRoot()).filter(name => name.startsWith('tmp-root-'))
    const { directory, remove } = temporary('sources')
    expect(directory.startsWith(`${temporaryRoot()}/sources-`)).toBe(true)
    // The store the suite's specs build, through the helper rather than in the host's /tmp.
    new Store(join(directory, 'db.sqlite')).close()
    expect(entriesOf(directory)).toEqual(['db.sqlite'])
    const automatic = tempDir()
    expect(automatic.startsWith(`${temporaryRoot()}/tmp-root-`)).toBe(true)
    remove()
    expect(entriesOf(directory)).toEqual([])
    rmSync(automatic, { recursive: true, force: true })
    expect(entriesOf(temporaryRoot()).filter(name => name.startsWith('tmp-root-'))).toEqual(before)
  })
})

describe('a run removes what it created', () => {
  it('removes the root of a passing run', () => {
    expect(run('passing.spec.ts')).toEqual({ status: 0, left: [] })
  })

  it('removes the root of a run whose spec throws', () => {
    const { status, left } = run('throwing.run.ts')
    // The spec failed and the run says so: the teardown removes the root without hiding the failure.
    expect(status).not.toBe(0)
    expect(left).toEqual([])
  })
})

describe('the sweep', () => {
  it('removes a root older than the bound whose run is gone, and leaves a young one and a live run\'s alone', () => {
    // Its own directory, as the roots directory, so the spec names what it sweeps without touching this run's root.
    const parent = join(temporaryRoot(), 'tmp-root-sweep')
    try {
      // A live root is this run's own, which the sweep leaves although it is older than the bound.
      const old = join(parent, '2147483000-1'), young = join(parent, '2147483001-1'), foreign = join(parent, 'unrelated')
      const live = join(parent, basename(temporaryRoot()))
      for (const path of [old, young, live, foreign]) mkdirSync(path, { recursive: true })
      const now = Date.now()
      // Driven by mtime, not by a signal: an interrupted run leaves a directory exactly like any other, and age is what tells them apart.
      utimesSync(old, new Date(now - SWEEP_AGE_MS - 60_000), new Date(now - SWEEP_AGE_MS - 60_000))
      utimesSync(live, new Date(now - SWEEP_AGE_MS - 60_000), new Date(now - SWEEP_AGE_MS - 60_000))
      expect(sweepRoots(parent, SWEEP_AGE_MS, now)).toEqual(['2147483000-1'])
      expect(readdirSync(parent).sort()).toEqual(['2147483001-1', 'unrelated', basename(temporaryRoot())].sort())
    } finally { rmSync(parent, { recursive: true, force: true }) }
  })

  it('removes nothing from a directory that is not there, so the first run on a fresh checkout starts cleanly', () => {
    expect(sweepRoots(join(temporaryRoot(), 'tmp-root-absent'))).toEqual([])
  })
})

/**
 * The regression the helper exists to stop: a spec that takes its directory from `os.tmpdir()` leaks into whatever the machine
 * mounts there, and the next one copies it. Every test file is read, so a new spec fails here before it can leak.
 */
describe('the guard', () => {
  // This spec spells the forbidden shapes out in order to recognise them, so it is the one file the guard reads past.
  const ALLOWED = ['tests/fixtures/tmp.ts', 'tests/tmp-root.spec.ts']
  /** A call that takes a directory from the host's temporary directory: `mkdtempSync(join(tmpdir(), …))`, `mkdtemp('/tmp/…')`. */
  const OFFENDING = /\b(?:mkdtemp|mkdtempSync|mkdtempDisposableSync|mkdtempDisposable)\s*\(\s*(?:join\s*\(\s*)?(?:(?:os\.)?tmpdir\(\)|['"]\/tmp)/

  it('finds a spec that takes its directory from os.tmpdir()', () => {
    expect(OFFENDING.test("const dir = mkdtempSync(join(tmpdir(), 'sources-'))")).toBe(true)
    expect(OFFENDING.test("await mkdtemp(join(os.tmpdir(), 'x-'))")).toBe(true)
    expect(OFFENDING.test("mkdtempSync('/tmp/dsh-git-')")).toBe(true)
    expect(OFFENDING.test('mkdtempSync(join(root, `sources-`))')).toBe(false)
  })

  it('leaves no spec taking its directory from os.tmpdir() or /tmp', async () => {
    const offenders: string[] = []
    for (const file of await testFiles()) {
      if (ALLOWED.includes(file)) continue
      const source = readFileSync(join(REPOSITORY, file), 'utf8')
      source.split('\n').forEach((line, index) => {
        // A comment may say what the suite no longer does; only code counts.
        if (OFFENDING.test(line) && !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//')) offenders.push(`${file}:${index + 1}`)
      })
    }
    expect(offenders).toEqual([])
  })
})

/** Every spec the suite runs, relative to the checkout, as `vitest` itself globs them. */
async function testFiles(): Promise<string[]> {
  const files: string[] = []
  for await (const file of glob(['tests/**/*.spec.{ts,tsx}', 'scripts/**/*.spec.{ts,tsx}'])) files.push(relative(REPOSITORY, join(REPOSITORY, file)))
  return files.sort()
}

afterAll(() => {
  // Every directory this spec made is gone, so the root holds only what the suite created and did not remove.
  expect(entriesOf(temporaryRoot()).filter(name => name.startsWith('tmp-root-'))).toEqual([])
})
