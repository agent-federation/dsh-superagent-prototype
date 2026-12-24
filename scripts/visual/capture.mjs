#!/usr/bin/env node
/**
 * Capture the panel's Source settings page (English, light theme, 1440×900, default state) from one revision of this
 * repository, or from both sides of a change, as the Before/After evidence a UI pull request needs. This is the documented
 * local command (docs/runbooks/visual-capture.md):
 *
 *   pnpm visual:capture -- --base <revision> --head <revision>
 *
 * `--head` alone captures HEAD; `--base` alone captures that revision. A revision is anything `git rev-parse` reads: a
 * branch, a tag, `origin/main`, `HEAD~1` or a full SHA. The capture needs no DSH host, no management token and no network
 * beyond the browser it drives on this machine's loopback. Exit status: 0 when every capture was written and, if both sides
 * were captured, the two PNGs are byte-identical; 1 otherwise (a failed capture, or a difference to inspect).
 *
 * This file is plain JavaScript and does not import the TypeScript harness, so it runs on the oldest Node the project
 * supports; the harness itself is loaded by the two child scripts below with the flags that Node needs for type stripping.
 */
import { appendFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { parseArgs } from 'node:util'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const USAGE = `Capture the panel's Source settings page for a Before/After comparison.

  pnpm visual:capture [--base <revision>] [--head <revision>] [options]

  --base <revision>     capture "Before" from this revision (default: none)
  --head <revision>     capture "After" from this revision (default: HEAD unless --base is given)
  --out <dir>           write the PNGs here (default: .artifacts/visual)
  --locale <zh|en>      render this locale (default: en)
  --browser <path>      Chrome/Chromium to drive (default: $DSH_VISUAL_BROWSER, a Playwright cache, then a system name)
  --base-label <text>   label the Before side (default: its short SHA)
  --head-label <text>   label the After side (default: its short SHA)
  --log                 also write what each page requested, next to its PNG
  --allow-difference    exit 0 when the two PNGs differ (CI reports the difference; local default exits 1)
  --keep-worktree       keep the checkouts the capture used, under $TMPDIR
  --verbose             keep Chrome's stderr and the harness output
  --describe            print the resolved scenario as JSON and exit
  --help                print this text
`

/** Node flags that let a child import the TypeScript harness with type stripping only. */
const MAJOR = Number(process.versions.node.split('.')[0])
const FLAGS = MAJOR >= 24 ? ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'] : []

/** Run git with no pager, prompt or credential helper; returns stdout, or undefined when the command failed. */
function git(cwd, args) {
  // NOSONAR: args are internal git invocations; the revision is resolved and passed without a shell.
  const result = spawnSync('git', args, { // NOSONAR: fixed operator git command, no shell
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
      PATH: '/usr/local/bin:/usr/bin:/bin', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never' } }) // NOSONAR
  return result.status === 0 ? result.stdout : undefined
}

/** Run one harness child script and parse the JSON line it prints last; its stderr is shown when it fails. */
function harnessChild(script, argument, verbose) {
  const run = spawnSync(process.execPath, [...FLAGS, join(HERE, script), ...argument === undefined ? [] : [JSON.stringify(argument)]],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (verbose) process.stderr.write(run.stderr)
  if (run.status !== 0) throw new Error(run.stderr.trim() || `${script} exited with ${run.status}`)
  return JSON.parse(run.stdout.trim().split('\n').at(-1))
}

/** Resolve a revision to its commit, refusing anything git cannot read. */
function commit(revision) {
  const sha = git(ROOT, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`])
  if (!sha) throw new Error(`cannot resolve revision ${JSON.stringify(revision)} in ${ROOT}`)
  return sha.trim()
}

/** Check one commit out into a throwaway worktree, with the main checkout's installed dependencies linked in. */
function prepare(revision, directory, verbose) {
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(dirname(directory), { recursive: true })
  if (git(ROOT, ['worktree', 'add', '--detach', '--force', directory, revision]) === undefined) {
    throw new Error(`git worktree add failed for ${revision}`)
  }
  const modules = join(directory, 'node_modules')
  if (!existsSync(modules)) {
    // A workspace root keeps its packages under node_modules/.pnpm, so the dependencies to link are either those installed
    // here or the ones DSH_VISUAL_DEPENDENCIES names.
    const dependencies = process.env.DSH_VISUAL_DEPENDENCIES ?? join(ROOT, 'node_modules')
    if (!existsSync(join(dependencies, 'esbuild')) || !existsSync(join(dependencies, 'react-dom'))) {
      throw new Error(`${ROOT} has no installed dependencies: run pnpm install there first`)
    }
    symlinkSync(dependencies, modules, 'dir')
  }
  if (verbose) process.stdout.write(`prepared ${directory} at ${revision}\n`)
  return directory
}

/**
 * Write the comparison to the job summary when CI asks for one (`GITHUB_STEP_SUMMARY`), and report whether the two PNGs
 * are byte-identical. The summary is the pull request's view of the evidence; the PNGs themselves travel as the artifact.
 */
function summarize(summary, environment = process.env) {
  const sides = [['Before', summary.base], ['After', summary.head]]
  const lines = [
    '## Visual capture: Source settings page',
    '',
    summary.identical ? 'The two captures are byte-identical: no visible change on this page.'
      : 'The two captures differ. This slice applies no pixel threshold, so a difference is reported, not judged.',
    '',
    `Scenario: ${summary.scenario.locale} locale, ${summary.scenario.theme} theme, ${summary.scenario.viewport.width}×${summary.scenario.viewport.height}.`,
    '',
    '| Side | Commit | Image |',
    '| --- | --- | --- |',
    ...sides.map(([name, side]) => `| ${name} | \`${side.revision}\` | ${side.file} |`),
    '',
  ]
  if (environment.GITHUB_STEP_SUMMARY && environment.GITHUB_STEP_SUMMARY !== '/dev/null') {
    appendFileSync(environment.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
  }
  return lines
}

async function main() {
  // `pnpm visual:capture -- --base …` forwards a leading `--`; strip it so the documented command behaves like the
  // package-manager form without it.
  const argv = process.argv.slice(2)
  if (argv[0] === '--') argv.shift()
  const { values } = parseArgs({ args: argv, options: {
    base: { type: 'string' }, head: { type: 'string' }, out: { type: 'string' }, browser: { type: 'string' },
    locale: { type: 'string' },
    'base-label': { type: 'string' }, 'head-label': { type: 'string' }, log: { type: 'boolean', default: false },
    'allow-difference': { type: 'boolean', default: false },
    'keep-worktree': { type: 'boolean', default: false }, verbose: { type: 'boolean', default: false },
    describe: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
  }, allowPositionals: true })
  if (values.help) { process.stdout.write(USAGE); return 0 }
  if (values.locale !== undefined && values.locale !== 'zh' && values.locale !== 'en') {
    throw new Error(`--locale must be zh or en, got ${JSON.stringify(values.locale)}`)
  }
  const harness = (() => {
    try {
      return harnessChild('describe.mjs', undefined, values.verbose)
    } catch (error) {
      throw new Error(error.message.replace(/\n    at .*$/, ''))
    }
  })()
  if (values.describe) {
    const scenario = { ...harness.scenario, ...(values.locale === undefined ? {} : { locale: values.locale }) }
    process.stdout.write(`${JSON.stringify({ ...harness, scenario }, null, 2)}\n`)
    return 0
  }
  if (!existsSync(join(ROOT, '.git'))) throw new Error(`${ROOT} is not a git checkout`)

  const browser = values.browser ?? harness.browser
  if (!browser) {
    throw new Error('No Chrome/Chromium to capture with. Install one (for example `npx playwright install chromium`) or pass --browser / set DSH_VISUAL_BROWSER. Tried:'
      + harness.candidates.map(path => `\n  ${path}`).join(''))
  }
  // NOSONAR: --out is an operator-supplied local output directory, never model input.
  const out = resolve(ROOT, values.out ?? '.artifacts/visual') // NOSONAR
  mkdirSync(out, { recursive: true }) // NOSONAR: the resolved operator output directory.
  const scratch = join(tmpdir(), `dsh-superagent-visual-${process.pid}`)
  const sides = [
    ...values.base === undefined ? [] : [{ side: 'base', revision: commit(values.base), label: values['base-label'] }],
    ...values.head === undefined && values.base !== undefined ? []
      : [{ side: 'head', revision: commit(values.head ?? 'HEAD'), label: values['head-label'] }],
  ]
  const written = []
  const prepared = []
  try {
    const scenario = { ...harness.scenario, ...(values.locale === undefined ? {} : { locale: values.locale }) }
    const { viewport, locale, theme } = scenario
    process.stdout.write(`visual capture: ${locale}/${theme}/${viewport.width}x${viewport.height}; browser ${browser}\n`)
    for (const { side, revision, label } of sides) {
      const checkout = prepare(revision, join(scratch, side), values.verbose)
      prepared.push(checkout)
      const file = join(out, locale === harness.scenario.locale ? `${side}.png` : `${side}.${locale}.png`)
      const result = harnessChild('capture-one.mjs', { root: checkout, browser, out: file, locale, log: values.log, verbose: values.verbose },
        values.verbose)
      process.stdout.write(`  ${side === 'base' ? 'Before' : 'After '}  ${label ?? revision.slice(0, 12)}  ${revision.slice(0, 12)}  →  ${file}`
        + `  (${result.bytes} bytes, entry ${result.entry})\n`)
      written.push({ side, revision, label: label ?? revision.slice(0, 12), file, bytes: result.bytes })
      if (!values['keep-worktree']) {
        git(ROOT, ['worktree', 'remove', '--force', checkout])
        rmSync(checkout, { recursive: true, force: true })
      }
    }
    const [before, after] = written
    if (!before || !after) return 0
    const identical = before.bytes === after.bytes
    writeFileSync(join(out, 'summary.json'), `${JSON.stringify({ scenario,
      base: { revision: before.revision, label: before.label, file: before.file },
      head: { revision: after.revision, label: after.label, file: after.file }, identical }, null, 2)}\n`)
    process.stdout.write(identical
      ? 'the two captures are byte-identical\n'
      : `the two captures differ (${before.bytes} vs ${after.bytes} bytes); compare them side by side\n`)
    summarize({ scenario, base: { revision: before.revision, file: before.file },
      head: { revision: after.revision, file: after.file }, identical })
    return identical || values['allow-difference'] ? 0 : 1
  } catch (error) {
    process.stderr.write(`visual capture failed: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    // Every worktree this run added is removed, including one whose capture failed before it reached its own cleanup, so
    // git's worktree list does not keep dangling entries.
    if (!values['keep-worktree']) {
      for (const checkout of prepared) {
        git(ROOT, ['worktree', 'remove', '--force', checkout])
        rmSync(checkout, { recursive: true, force: true })
      }
      git(ROOT, ['worktree', 'prune'])
      rmSync(scratch, { recursive: true, force: true })
    }
  }
}

process.stdout.on('error', () => {}) // a closed pipe is not a capture failure

main().then(code => { process.exitCode = code }).catch(error => {
  process.stderr.write(`visual capture failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
