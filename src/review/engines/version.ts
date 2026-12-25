/**
 * The PR-Agent version expectation of a deployment that opts into the engine.
 *
 * The adapter parses PR-Agent v0.51.0's plain-diff JSON. Which release is installed is the operator's to provision — this
 * repository builds no Python environment — so the host does not pin a binary. It does state what it expects: at startup it
 * runs `<command> --version` and warns when the answer names a release other than the configured `engineVersion`, or no
 * release at all. A mismatch is a warning, never a refusal: a review of a mismatched release is refused or mapped by the
 * adapter itself, and a deployment whose version probe fails keeps running with the engine it configured.
 */
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker } from '../../infra/environment.ts'
import { PR_AGENT_ENGINE_VERSION } from './pr-agent.ts'

/** What the version probe learned, as one sentence for the startup log, or undefined when there is nothing to say. */
export interface PrAgentVersionReport { ok: boolean; detail: string }
/** The greatest time the version probe may take; a `--version` that hangs must not hold startup. */
const PROBE_TIMEOUT_MS = 20_000

/** The release a `pr-agent --version` answer names, when it names one. */
export function parsePrAgentVersion(output: string): string | undefined {
  // `pr-agent, version 0.51.0`, `PR-Agent 0.51.0`, and a bare `0.51.0` all name one release; anything else names none.
  return /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(output)?.[1]
}

/**
 * Runs `<command> --version` once at startup and describes the expectation.
 *
 * The probe uses the deployment's own `PATH` and a 20-second ceiling, and reads only the tool's version line: it never runs
 * a review and never reads a provider value. A command that cannot be started, exits non-zero or prints no release is
 * reported as `ok: false` with the reason, so the operator sees the misconfiguration at startup rather than on the first
 * review request.
 */
export async function checkPrAgentVersion(subprocess: SubprocessRuntime, command: string, args: readonly string[],
  engineVersion: string, options: { cwd: string; signal: AbortSignal }): Promise<PrAgentVersionReport> {
  const expected = engineVersion.trim() || PR_AGENT_ENGINE_VERSION
  let output: string
  try {
    output = await runAsWorker(subprocess, [command, ...args, '--version'], options.cwd,
      AbortSignal.any([options.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]))
  } catch (error) {
    return { ok: false, detail: `PR-Agent is configured (${command}) but \`--version\` failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  const found = parsePrAgentVersion(output)
  if (!found) return { ok: false, detail: `PR-Agent ${command} --version printed no release (\`${output.trim().slice(0, 200)}\`); the adapter expects v${expected}` }
  if (found !== expected)
    return { ok: false, detail: `PR-Agent ${command} reports version ${found}, but this build configures ${expected} and its plain-diff JSON is the shape ${expected} writes` }
  return { ok: true, detail: `PR-Agent ${command} reports version ${found}, the configured expectation` }
}
