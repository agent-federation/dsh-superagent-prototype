/**
 * Contracts between the Worker sandbox runtime and the container-backed shell
 * executor, plus the exact environment allowlist passed into a Worker container.
 */
import type { Ticket } from '../core/index.ts'
import type { SandboxGeneration } from '../app/sandbox.ts'

/** Agent preset of a Worker's spawned subagents (defined in cordis.patch.yml). */
export const WORKER_SUBAGENT_PRESET = 'dsh-superagent-worker-subagent'

/**
 * Environment variables a Worker container may receive (O-C5). Only the declared
 * Ticket-scoped `DSH_SUPERAGENT_*` variables are passed; DSH host variables such as
 * `DSH_HOME`, `DSH_PROFILE_DIR`, `DSH_SESSION_ID`, tokens and host paths are never
 * passed.
 */
export const WORKER_ENV_ALLOWLIST: readonly string[] = [
  'DSH_SUPERAGENT_DIR',
  'DSH_SUPERAGENT_NAME',
  'DSH_SUPERAGENT_TICKET',
  'DSH_SUPERAGENT_BLOCKED_COMMANDS',
  'DSH_SUPERAGENT_GITHUB_REPOSITORY',
  'DSH_SUPERAGENT_GITHUB_ACCOUNT',
  'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL',
  'DSH_SUPERAGENT_GITHUB_NUMBER',
  'DSH_SUPERAGENT_GITHUB_PR_HEAD',
  'DSH_SUPERAGENT_FEISHU_BOT',
  'DSH_SUPERAGENT_FEISHU_CHAT',
]

/** Filters execution-environment variables down to the Worker container allowlist. */
export function allowlistedWorkerEnvironment(variables: readonly { key: string; value: string }[]): Record<string, string> {
  const env: Record<string, string> = {}
  for (const variable of variables) {
    if (WORKER_ENV_ALLOWLIST.includes(variable.key)) env[variable.key] = variable.value
  }
  return env
}

/** The Worker sandbox runtime state a resumed Assignment is launched under (#303): the sandbox is configured, it can start new ones, and it serves the Assignment's shell calls. */
export interface LaunchCheck {
  ok: boolean
  reason: string
}

/** Where a Worker shell call runs. */
export type ShellTarget =
  | { mode: 'local' }
  | {
    mode: 'container'
    containerId: string
    assignmentId: string
    ticketId: string
    generation: number
    /** Allowlisted DSH_SUPERAGENT_* environment for the container. */
    environment: Record<string, string>
    docker: { binary: string; host: string }
    /** Host-owned working directory for the Docker CLI child (never an Assignment directory). */
    hostCwd: string
  }
  | { mode: 'unavailable'; reason: string }

/** The service the container shell plugin injects (provided by the runtime as `workerSandbox`). */
export interface WorkerSandboxShellHost {
  /** Resolves the execution target for one shell call. */
  targetFor(input: { workdir: string; sessionId?: string }): ShellTarget
}

/** The 1-based ordinal of `assignmentId` among the Ticket's Assignments, used for generation fencing. */
export function sandboxGeneration(ticket: Pick<Ticket, 'id' | 'assignments'>, assignmentId: string): SandboxGeneration {
  const index = ticket.assignments.findIndex(assignment => assignment.id === assignmentId)
  return { ticketId: ticket.id, assignmentId, generation: index === -1 ? ticket.assignments.length + 1 : index + 1 }
}
