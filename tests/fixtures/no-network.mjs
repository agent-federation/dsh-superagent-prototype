/**
 * A preload for the policy compiler's CLI test: every outgoing connection Node can start throws, and an attempt is recorded in
 * the file named by NO_NETWORK_REPORT (if set) so a test can assert that nothing tried. The CLI under test must never dial.
 *
 * The imports carry no `node:` prefix on purpose: Node runs the CLI's TypeScript with strip-only typing, which fails a module
 * that imports a builtin by `node:` specifier. These are the same builtins `node:fs` and the rest name.
 */
import { appendFileSync } from 'fs'
import net from 'net'
import tls from 'tls'
import dns from 'dns'

const report = process.env.NO_NETWORK_REPORT
const refuse = (what) => () => {
  if (report) appendFileSync(report, `${what}\n`)
  throw new Error(`network access is refused in this test (${what})`)
}
net.connect = refuse('net.connect')
net.createConnection = refuse('net.createConnection')
tls.connect = refuse('tls.connect')
dns.lookup = refuse('dns.lookup')
dns.resolve = refuse('dns.resolve')
