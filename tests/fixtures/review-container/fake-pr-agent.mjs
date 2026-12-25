#!/usr/bin/env node
/**
 * The fake PR-Agent a container-profile run uses instead of the real engine (#255).
 *
 * It is never run from this file in a container: scripts/review/container-smoke.sh stamps it, which replaces the
 * `__REVIEW_SMOKE_RAW__` slot with the claim it answers, copies it over `<image root>/opt/pr-agent/bin/pr-agent`, and
 * makes it executable. It answers the flag surface the adapter calls (`--diff-file <path> --json-output <path> review`):
 * it records the flags, the working directory and the environment names it was handed in a log beside the output, and it
 * writes a deterministic PR-Agent-shaped raw claim for the fixture's one changed file.
 *
 * `REVIEW_SMOKE_ENGINE` selects the answer: `review` (the default) writes the claim, and `fail` exits 7 with a
 * diagnostic, which is how the smoke reaches the CLI's refusal path. No model, no key and no network are involved.
 *
 * Nothing here is PR-Agent: it is the seam that proves the image reaches an engine, hands it a checkout and the captured
 * shape, and leaves an artifact. A real model call is phase 4a, not this fixture.
 */
import { appendFileSync, writeFileSync } from 'node:fs'

/** The raw claim in PR-Agent v0.51.0's plain-diff JSON shape, pinned to the fixture's one changed file. */
const RAW = `__REVIEW_SMOKE_RAW__`
const argv = process.argv.slice(2)
const flag = (name) => { const at = argv.indexOf(name); return at < 0 ? undefined : argv[at + 1] }
const output = flag('--json-output')
const diffFile = flag('--diff-file')
const log = output === undefined ? undefined : `${output}.engine.log`
// The smoke's mark: the diff the adapter handed the engine, so a refusal case can show the engine was never started.
if (process.env.REVIEW_SMOKE_MARK !== undefined) appendFileSync(`${output}.started`, process.env.REVIEW_SMOKE_MARK)
if (log !== undefined) appendFileSync(log, `${JSON.stringify({
  argv, cwd: process.cwd(), diffFile, output, uid: process.getuid?.(), gid: process.getgid?.(),
  // Names only: the smoke asserts which provider names reached the engine, never their values. HOME is a name too, and
  // the smoke asserts it is the run's private directory rather than the fixture's.
  envNames: Object.keys(process.env).filter(name => name === 'HOME' || name.startsWith('OPENAI__') || name.startsWith('CONFIG__')).sort(),
  home: process.env.HOME,
})}\n`)
if (output === undefined) {
  process.stderr.write('fake pr-agent: the adapter did not pass --json-output\n')
  process.exit(2)
}
if (process.env.REVIEW_SMOKE_ENGINE === 'fail') {
  process.stderr.write('fake pr-agent: refused by REVIEW_SMOKE_ENGINE=fail\n')
  process.exit(7)
}
writeFileSync(output, RAW)
