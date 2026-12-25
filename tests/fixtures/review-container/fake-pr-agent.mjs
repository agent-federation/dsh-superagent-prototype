#!/usr/local/bin/node
/**
 * The fake PR-Agent a container-profile run uses instead of the real engine (#255).
 *
 * It is never run from this file in a container: scripts/review/container-smoke.sh stamps it, which replaces the
 * slot with the claim it answers, copies it over `<image root>/opt/pr-agent/bin/pr-agent`, and
 * makes it executable. It answers the flag surface the adapter calls (`--diff-file <path> --json-output <path> review`):
 * it records the flags, the working directory and the environment names it was handed in a log beside the output, and it
 * writes a deterministic PR-Agent-shaped raw claim for the fixture's one changed file.
 *
 * `CONFIG__SMOKE_ENGINE` selects the answer: `review` (the default) writes the claim, and `fail` exits 7 with a
 * diagnostic, which is how the smoke reaches the CLI's refusal path. No model, no key and no network are involved.
 *
 * The shebang names the image's Node by its absolute path: the container profile gives the engine only the environment
 * names it allows (no PATH), so `#!/usr/bin/env node` cannot resolve anything inside the container.
 *
 * Nothing here is PR-Agent: it is the seam that proves the image reaches an engine, hands it a checkout and the captured
 * shape, and leaves an artifact. A real model call is phase 4a, not this fixture.
 */
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The raw claim in PR-Agent v0.51.0's plain-diff JSON shape, pinned to the fixture's one changed file. */
const RAW = `__REVIEW_SMOKE_RAW__`
/** The provider-related names the engine received, in a fixed order. A code-point comparator keeps the order independent
 * of the host's locale, which the default `sort()` collation does not guarantee. */
const providerNames = (environment) => Object.keys(environment)
  .filter(name => name === 'HOME' || name.startsWith('OPENAI__') || name.startsWith('CONFIG__'))
  .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
const argv = process.argv.slice(2)
const flag = (name) => { const at = argv.indexOf(name); return (at < 0 ? undefined : argv[at + 1]) ?? undefined }
const output = flag('--json-output')
const diffFile = flag('--diff-file')
// What this engine did is recorded where the smoke can read it: under /out, the one directory a run leaves behind. The
// adapter's own output file lives in a disposable workspace the runner deletes, so a log beside it is never seen.
// The directory is the image's, not an argument: /out in the container, the mounted output directory otherwise.
const RECORD_DIRECTORY = '/out'
/** One line of JSON appended to a file under RECORD_DIRECTORY, or nothing when that directory is not writable here. */
const record = (file, entry) => {
  try { appendFileSync(join(RECORD_DIRECTORY, file), `${JSON.stringify(entry)}\n`) } catch { /* a run without /out proves nothing about the engine */ }
}
/** The smoke's control names, deliberately among the ones the container profile forwards (CONFIG__*): the only names an
 * engine receives are the provider's. */
const control = (name) => process.env[`CONFIG__SMOKE_${name}`]
const mark = control('MARK')
// The mark: a line per invocation, so a refusal case can show the engine was never started.
if (mark !== undefined) record('fake-pr-agent.started', { mark })
record('fake-pr-agent.engine.log', {
  mark, argv, cwd: process.cwd(), diffFile, output, uid: process.getuid?.(), gid: process.getgid?.(),
  // Names only: the smoke asserts which provider names reached the engine, never their values. HOME is a name too, and
  // the smoke asserts it is the run's private directory rather than the fixture's.
  envNames: providerNames(process.env),
  home: process.env.HOME,
})
if (output === undefined) {
  process.stderr.write('fake pr-agent: the adapter did not pass --json-output\n')
  process.exit(2)
}
if (control('ENGINE') === 'fail') {
  process.stderr.write('fake pr-agent: refused by CONFIG__SMOKE_ENGINE=fail\n')
  process.exit(7)
}
writeFileSync(output, RAW)
