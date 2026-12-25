#!/usr/bin/env node
/**
 * Packs one decision window into a PAP v0.1 package and puts it to the pinned `pap` verifier (`#216`, `docs/019`).
 *
 *   PAP_VERIFIER=/opt/pap-verifier/dist/node-entry.js node scripts/pap-decision-window.ts \
 *     --state-dir /srv/dsh-superagent/state --checkpoints /ops/audit/checkpoints.jsonl \
 *     --since 2026-12-01T00:00:00.000Z --until 2027-01-01T00:00:00.000Z \
 *     --release /srv/dsh-superagent/dsh-runtime-release.json \
 *     --work-dir /srv/dsh-superagent/pap/packages --receipts /srv/dsh-superagent/pap/receipts \
 *     --now 2026-12-25T00:00:00Z
 *
 * It reads the decision export through the instance's management credential as the service principal (the same boundary
 * `scripts/decision-export-consumer.ts` uses), reads the operator's management-audit checkpoint file (the one the audit verifier
 * is given), takes the running release's manifest when one is named, and packs the window with the host's Policy digest and
 * runtime identity. The verifier is then run as an external process; nothing of it is imported and no dependency is added.
 *
 * Exit status: 0 the receipt was written and its verdict is `PASS`; 1 the receipt was written and its verdict is not `PASS`
 * (the verifier's own result, not a harness failure); 2 the invocation is wrong or the window could not be read; 3 the
 * invocation was refused before a receipt existed (no verifier, an unpinned verifier, a missing checkpoint or release identity,
 * a malformed window). A refusal never prints or writes a verdict.
 *
 * Node runs the TypeScript directly (its built-in type stripping), as `scripts/audit-verify.ts` is run. The script imports the
 * project's own modules and the pinned verifier only as a subprocess.
 */
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { manifestDigest as releaseManifestDigest, parseManifestText } from '../src/release/manifest.ts'
import {
  formatReceipt, formatRefusal, policyClaim, readCheckpoint, verifyWindow, windowFrom,
  type ProducerIdentity, type ReleaseIdentity, type VerifierPin,
} from '../src/pap/index.ts'
import { exportUrl, profilePort, readExport, readSettings, windowPolicyVersion as windowPolicyVersionOf } from './pap-decision-window-support.ts'

const USAGE = `usage: pap-decision-window.ts --state-dir <dir> --checkpoints <file> [options]

Reads one decision window, packs it as a PAP v0.1 package and verifies it with the pinned PAP verifier.

  --state-dir <dir>        The instance's state directory (management-token, and the settings the Policy digest covers)
  --checkpoints <file>     The operator's management-audit checkpoint file (docs/010)
  --release <file>         The running runtime release manifest (dsh-runtime-release.json); required
  --since <timestamp>      Inclusive window start, ISO-8601 UTC, forwarded to the export endpoint
  --until <timestamp>      Inclusive window end, ISO-8601 UTC, forwarded to the export endpoint
  --url <origin>           Management API origin (default: $DSH_SUPERAGENT_URL or the profile's webserver port)
  --profile <name>         DSH profile for the default URL (default: $DSH_SUPERAGENT_PROFILE or superagent)
  --package-id <id>        The package's stable label (default: dsh-superagent.decision-window)
  --work-dir <dir>         Where the package is written (default: a temporary directory, printed in the report)
  --receipts <dir>         Where the receipt is written (default: ./pap-receipts)
  --now <RFC3339>          Fixed evaluation clock for the verifier
  --pin-version <v>        Refuse a verifier whose version is not v
  --pin-implementation <d> Refuse a verifier whose implementationDigest is not d
  --pin-artifact <d>       Refuse a verifier whose file SHA-256 is not d
  --json                   Print the receipt as JSON (default: the text report)
  --help                   Show this help

PAP_VERIFIER names the verifier: an absolute path (or ~/...) to its executable, its dist/node-entry.js, or its package directory.
Unset is a refusal, never a skip.`

interface CliOptions {
  stateDir?: string
  checkpoints?: string
  release?: string
  since?: string
  until?: string
  url?: string
  profile?: string
  packageId: string
  workDir?: string
  receipts: string
  now?: string
  pin: VerifierPin
  json: boolean
}

/** A usage-level failure: the invocation is wrong, so nothing was read and nothing was verified. */
export class UsageError extends Error {}

function parseCli(argv: string[]): CliOptions | 'help' {
  let parsed
  try {
    parsed = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      help: { type: 'boolean', short: 'h' },
      'state-dir': { type: 'string' }, checkpoints: { type: 'string' }, release: { type: 'string' },
      since: { type: 'string' }, until: { type: 'string' }, url: { type: 'string' }, profile: { type: 'string' },
      'package-id': { type: 'string' }, 'work-dir': { type: 'string' }, receipts: { type: 'string' }, now: { type: 'string' },
      'pin-version': { type: 'string' }, 'pin-implementation': { type: 'string' }, 'pin-artifact': { type: 'string' },
      json: { type: 'boolean' },
    } })
  } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)) }
  if (parsed.values.help) return 'help'
  const values = parsed.values
  const pin: VerifierPin = {
    ...(values['pin-version'] === undefined ? {} : { version: values['pin-version'] }),
    ...(values['pin-implementation'] === undefined ? {} : { implementationDigest: values['pin-implementation'] }),
    ...(values['pin-artifact'] === undefined ? {} : { artifactDigest: values['pin-artifact'] }),
  }
  return {
    ...(values['state-dir'] === undefined ? {} : { stateDir: values['state-dir'] }),
    ...(values.checkpoints === undefined ? {} : { checkpoints: values.checkpoints }),
    ...(values.release === undefined ? {} : { release: values.release }),
    ...(values.since === undefined ? {} : { since: values.since }),
    ...(values.until === undefined ? {} : { until: values.until }),
    ...(values.url === undefined ? {} : { url: values.url }),
    ...(values.profile === undefined ? {} : { profile: values.profile }),
    packageId: values['package-id'] ?? 'dsh-superagent.decision-window',
    ...(values['work-dir'] === undefined ? {} : { workDir: values['work-dir'] }),
    receipts: values.receipts ?? 'pap-receipts',
    ...(values.now === undefined ? {} : { now: values.now }),
    pin,
    json: values.json === true,
  }
}

/** The PAP timestamp grammar of RFC 4.4.1: an instant with an uppercase Z, whatever instant the operator wrote. */
function normalizeInstant(value: string): string {
  const millis = Date.parse(value)
  if (!Number.isFinite(millis)) throw new UsageError(`--now is not an ISO-8601 instant: ${value}`)
  return new Date(millis).toISOString()
}

/** The release identity a PAP package declares, read from the manifest the running image published. */
export function releaseIdentity(manifestPath: string): ReleaseIdentity {
  let text: string
  try { text = readFileSync(manifestPath, 'utf8') } catch (error) { // NOSONAR(S8707): operator-supplied absolute manifest path.
    throw new UsageError(`the release manifest ${manifestPath} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  let manifest
  try { manifest = parseManifestText(text) } catch (error) {
    throw new UsageError(`the release manifest ${manifestPath} is not one this host reads: ${error instanceof Error ? error.message : String(error)}`)
  }
  return {
    manifestDigest: releaseManifestDigest(manifest),
    facts: {
      releaseVersion: manifest.release_version,
      releaseSequence: manifest.release_sequence,
      sourceCommit: manifest.source.commit,
      sourceRepository: manifest.source.repository,
      imageDigest: manifest.image.digest,
      publishedAt: manifest.published_at,
    },
  }
}

export async function main(argv: string[], io?: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream }): Promise<number> {
  const output = io ?? { stdout: process.stdout, stderr: process.stderr }
  const write = (stream: NodeJS.WritableStream, text: string): void => { stream.write(`${text}\n`) }
  let options: CliOptions | 'help'
  try { options = parseCli(argv) } catch (error) { write(output.stderr, `pap-decision-window: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`); return 2 }
  if (options === 'help') { write(output.stdout, USAGE); return 0 }
  if (options.stateDir === undefined || !isAbsolute(options.stateDir)) { write(output.stderr, `pap-decision-window: --state-dir must be an absolute path\n\n${USAGE}`); return 2 }
  if (options.checkpoints === undefined || !isAbsolute(options.checkpoints)) { write(output.stderr, `pap-decision-window: --checkpoints must be an absolute path\n\n${USAGE}`); return 2 }
  if (options.release === undefined || !isAbsolute(options.release)) { write(output.stderr, `pap-decision-window: --release must be an absolute path to the running release manifest\n\n${USAGE}`); return 2 }
  if (options.workDir !== undefined && !isAbsolute(options.workDir)) { write(output.stderr, 'pap-decision-window: --work-dir must be an absolute path\n'); return 2 }
  if (!isAbsolute(options.receipts)) { write(output.stderr, 'pap-decision-window: --receipts must be an absolute path\n'); return 2 }

  try {
    const baseUrl = options.url ?? (process.env.DSH_SUPERAGENT_URL || `http://127.0.0.1:${profilePort(options.profile ?? (process.env.DSH_SUPERAGENT_PROFILE || 'superagent'))}`)
    const lines = await readExport(options.stateDir, baseUrl, { ...(options.since === undefined ? {} : { since: options.since }), ...(options.until === undefined ? {} : { until: options.until }) })
    const settings = readSettings(options.stateDir)
    const window = windowFrom(lines, { ...(options.since === undefined ? {} : { since: options.since }), ...(options.until === undefined ? {} : { until: options.until }) })
    const policyVersion = windowPolicyVersionOf(window)
    const identity: ProducerIdentity = {
      runtime: { producer: { name: 'dsh-superagent', version: '0.1.0' }, dsh: process.env.DSH_VERSION ?? process.env.DSH_SUPERAGENT_DSH_VERSION, node: process.version },
      release: releaseIdentity(options.release),
    }
    const outcome = verifyWindow({
      packageId: options.packageId,
      createdAt: options.now === undefined ? new Date().toISOString() : normalizeInstant(options.now),
      window,
      policy: policyClaim(settings, policyVersion),
      checkpoint: readCheckpoint(options.checkpoints),
      identity,
      verifierSpec: process.env.PAP_VERIFIER,
      pin: options.pin,
      workDirectory: options.workDir ?? resolve(process.cwd(), 'pap-packages'),
      receiptDirectory: resolve(options.receipts),
      ...(options.now === undefined ? {} : { now: normalizeInstant(options.now) }),
    })
    if (!outcome.ok) {
      write(output.stderr, formatRefusal(outcome.refusal))
      return 3
    }
    if (options.json) write(output.stdout, JSON.stringify(outcome.receipt, null, 2))
    else write(output.stdout, `${formatReceipt(outcome.receipt)}${outcome.packageDirectory === undefined ? '' : `\nPackage directory: ${outcome.packageDirectory}`}${outcome.receiptPath === undefined ? '' : `\nReceipt: ${outcome.receiptPath}`}`)
    return outcome.receipt.verdict === 'PASS' ? 0 : 1
  } catch (error) {
    write(output.stderr, `pap-decision-window: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
}


if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2))
