/**
 * Capture one checkout, printing one line of JSON for `capture.mjs` to read. Run by the capture with the flags its Node
 * needs to import the TypeScript harness; not used on its own.
 */
import { capture } from '../../tests/fixtures/visual/harness.ts'

const request = JSON.parse(process.argv[2])
const result = await capture(request)
process.stdout.write(`${JSON.stringify({ out: result.out, bytes: result.bytes, entry: result.entry })}\n`)
