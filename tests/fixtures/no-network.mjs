/**
 * A preload for the policy compiler's CLI test: every outgoing connection Node can start throws, and an attempt is recorded in
 * the file named by NO_NETWORK_REPORT (if set) so a test can assert that nothing tried. The CLI under test must never dial.
 */
import { appendFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'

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
syncBuiltinESMExports()
