#!/usr/bin/env node
/**
 * A fake PR-Agent executable for the G-spike (#221).
 *
 * It has the real CLI's plain-diff surface (`--diff-file`, `--json-output`, `review`), writes the captured v0.51.0
 * response, and records the child environment so the test can prove which variables reached it. It never calls a model
 * and never reads a real key; the key in the spike is a fixed fake value.
 */
import { readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const arg = name => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const output = arg('--json-output')
if (!output) {
  console.error('fake-pr-agent: --json-output is required')
  process.exit(2)
}
const fixture = process.env.SPIKE_FIXTURE_PATH
if (!fixture) {
  console.error('fake-pr-agent: SPIKE_FIXTURE_PATH is not set')
  process.exit(2)
}
let raw = readFileSync(fixture, 'utf8')
// The negative case: a finding outside the reviewed change must be refused by the adapter, not accepted.
if (process.env.SPIKE_FIXTURE_VARIANT === 'outside') raw = raw.replaceAll('src/math.ts', 'src/secret.ts')
// The budget case: a successful result that reports more tokens than the delegation allowed.
if (process.env.SPIKE_FIXTURE_VARIANT === 'overbudget') {
  const parsed = JSON.parse(raw)
  parsed.usage.prompt_tokens = 200_000
  parsed.usage.completion_tokens = 50_000
  parsed.usage.total_tokens = 250_000
  raw = JSON.stringify(parsed)
}
writeFileSync(output, raw)
if (process.env.SPIKE_RAW_OUTPUT) writeFileSync(process.env.SPIKE_RAW_OUTPUT, raw)

const captured = {}
for (const name of ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'OPENAI__KEY', 'OPENAI__API_BASE', 'CONFIG__MODEL',
  'GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PAT', 'GIT_ASKPASS', 'SSH_AUTH_SOCK', 'GH_CONFIG_DIR', 'LD_PRELOAD']) {
  const value = process.env[name]
  captured[name] = value === undefined ? null : name === 'OPENAI__KEY' ? '<set>' : value
}
captured.cwd = process.cwd()
captured.argv = args
const diffFile = arg('--diff-file')
captured.diff = diffFile ? readFileSync(diffFile, 'utf8') : null
if (process.env.SPIKE_ENV_CAPTURE) writeFileSync(process.env.SPIKE_ENV_CAPTURE, JSON.stringify(captured, null, 2))
process.exit(0)
