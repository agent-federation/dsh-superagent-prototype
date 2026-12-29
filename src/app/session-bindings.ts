/**
 * The `agent/created` adapter of the host-owned session-bindings writer (design §1.3 option A). `Sessions.install()` calls
 * `observe(agent)` from the serial `agent/created` listener it already owns — never from a second subscriber — so the
 * writer's failure path stays inside a listener that must not throw, and the deployment's on/off switch is one composition
 * decision in `Runtime`. The writer itself is `src/session-bindings/`: no tool, no route and no agent-invokable surface.
 *
 * Each attempt logs exactly one line: at debug level for the reasons that are expected on a healthy host (`derivedSession`,
 * `not_an_orchestrator`, the identical entry already present) and at warning level for every other reason. The line carries
 * the static reason code and the Session id — nothing else from the Session, so no title, prompt or path reaches the log
 * (§3.4, §7 row 27).
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { EXPECTED_REASONS } from '../session-bindings/index.ts'
import type { BindingHeader } from '../session-bindings/index.ts'
import type { BindingOutcome } from '../session-bindings/reasons.ts'
import type { SessionBindingsWriter } from '../session-bindings/index.ts'

/** The one log line per attempt: `dsh-superagent session bindings <outcome> <session> [<reason>]`. */
export function bindingLogLine(outcome: BindingOutcome): string {
  const session = outcome.sessionId === '' ? '-' : outcome.sessionId
  switch (outcome.kind) {
    // §2.5: a used exact override is reported with its fixed marker.
    case 'written': return `dsh-superagent session bindings written ${session}${outcome.override ? ' exactOverride' : ''}`
    case 'idempotent': return `dsh-superagent session bindings idempotent ${session}`
    // §4.4: a directory fsync that failed after the rename is committed, and says so with a durability warning.
    case 'committed': return `dsh-superagent session bindings committed ${session} writeFailed: the entry is written but the directory was not synced`
    default: return `dsh-superagent session bindings refused ${session} ${outcome.reason}`
  }
}

/** Whether a line is reported at warning level; the expected refusals are debug only, and a committed-but-unsynced entry warns. */
export const bindingIsWarning = (outcome: BindingOutcome): boolean =>
  outcome.kind === 'committed' || (outcome.kind === 'refused' && !EXPECTED_REASONS.has(outcome.reason))

/** The logger surface the adapter uses, which is `ctx.logger` of a DSH context. */
export interface BindingLogger {
  debug(...args: unknown[]): void
  warn(...args: unknown[]): void
}

/**
 * The writer as `SessionsHost` receives it: `observe` for a freshly created Session, and `enabled` so the runtime logs the
 * boot line exactly once for a writer that runs.
 */
export interface SessionBindingsHost {
  readonly enabled: boolean
  observe(agent: Pick<Agent, 'session'>): void
}

/** The header fields the writer reads from an agent's Session (§3.1); everything else on the Session stays unread. */
export function headerOf(agent: Pick<Agent, 'session'>): BindingHeader {
  const header = agent.session.header
  return { sessionId: header.id, cwd: header.cwd, agentPreset: header.agentPreset, origin: header.origin }
}

/** Wrap the writer for the lifecycle listener. `observe` never throws: the writer reports every failure as an outcome. */
export function sessionBindingsHost(writer: SessionBindingsWriter, logger: BindingLogger): SessionBindingsHost {
  return {
    get enabled() { return writer.enabled },
    observe(agent) {
      // A header that cannot even be read is reported as a failed attempt; it is never an exception out of the listener.
      const outcome = ((): BindingOutcome => { try { return writer.bind(headerOf(agent)) } catch { return { kind: 'refused', reason: 'writeFailed', sessionId: '' } } })()
      const line = bindingLogLine(outcome)
      if (bindingIsWarning(outcome)) logger.warn('%s', line)
      else logger.debug('%s', line)
    },
  }
}
