/**
 * Print the capture scenario and the browser `capture.mjs` will drive, so that script (plain JavaScript, no TypeScript
 * harness import) can report them. Run by the capture with the flags its Node needs to import the harness.
 */
import { browserCandidates, SCENARIO } from '../../tests/fixtures/visual/harness.ts'
import { existsSync } from 'node:fs'

const candidates = browserCandidates(process.env)
process.stdout.write(JSON.stringify({ scenario: SCENARIO, browser: candidates.find(path => existsSync(path)), candidates }) + '\n')
