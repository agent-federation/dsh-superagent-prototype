/**
 * Host-enforced capability checks for a Ticket's Worker tool surface: which paths an
 * in-process tool may touch and which resources a Worker may read.
 *
 * This is a policy check in trusted code over model-controlled arguments, not an OS
 * boundary: the shell it does not confine can still act with the host's authority, and a
 * symlink swapped between this check and the tool's own open is a residual risk (see
 * docs/003-execution.md).
 */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { liveTicket, type Ticket } from '../core/index.ts'

/** The canonical directories a Worker's capability checks are relative to. */
export interface CapabilityRoots {
  /** The Ticket's own workspace, the only directory its file tools may read or write. */
  ticket: string
}

/** One in-process call to check, and the Ticket it speaks for. */
export interface CapabilityCheck {
  ticketId: string
  roots?: CapabilityRoots
  /** Hops from the Worker Session: 0 for the Worker itself, 1 for its direct subagent. */
  depth?: number
}

/**
 * Resource prefixes an Executor Session may read through orchestrator_read, one per
 * executor entry of RESOURCES in src/app/resources.ts. tests/capabilities.spec.ts checks
 * that this list matches that table.
 */
export const EXECUTOR_RESOURCES: readonly string[] = ['thread/', 'ticket/', 'trigger/', 'prompts/', 'feishu/', 'github/']

/** How deep a Worker's subagent tree may go before the guard refuses another subagent. */
export const MAX_SUBAGENT_DEPTH = 3

/**
 * The reason class of a refused Worker tool call, safe to count and display: it names the
 * policy that refused the call, never a path, pattern, resource or other model-supplied text.
 */
export type CapabilityDenialReason =
  | 'toolDenied'
  | 'toolNotAllowed'
  | 'noTicketDirectory'
  | 'invalidPath'
  | 'invalidPattern'
  | 'outsideTicket'
  | 'invalidResource'
  | 'resourceDenied'
  | 'depthLimit'

/** A structured capability refusal: the message the Worker sees and the reason class to observe. */
export interface CapabilityDenial { message: string; reason: CapabilityDenialReason }

/**
 * File tools a Worker never gets (O3): they are removed from its surface until a guarded
 * provisioning design exists. The refusal is recorded under `toolDenied`.
 */
export const WORKER_FILE_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep'] as const

/** The tools a read-only reviewer Session may use; everything else is refused by the host guard. */
export const REVIEWER_TOOLS: readonly string[] = ['read', 'read_image', 'glob', 'grep', 'todo_write', 'skill']

/** Tools that reach other Sessions or agents, which a v1 Worker does not need. */
const DENIED_TOOLS = new Set(['send_message', 'list_agents', 'interrupt_agent'])

/**
 * The Worker's own Ticket-scoped tools, registered by src/app/tools/executor.ts: their
 * implementation already acts only on the Session's Ticket.
 */
const SELF_TOOLS = new Set(['orchestrator_ack', 'orchestrator_report', 'orchestrator_thread_unrelated',
  'orchestrator_thread_follow', 'orchestrator_trigger_handback',
  // A review-thread resolve names its own pull request and comment; the broker derives everything else, and this
  // guard has no path to check (#153).
  'orchestrator_review_resolve'])

/**
 * Tools with no caller-controlled filesystem path, checked for name only. `web_search` and
 * `web_fetch` are deliberately absent: egress is default-deny, and a subagent under the
 * standard preset must not regain either without an explicit, scoped egress grant.
 */
const UNPATHED_TOOLS = new Set(['bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'todo_write', 'skill',
  'list_subagent_models'])

/** Resolves a path through the symlinks that exist, appending the components that do not. */
function canonical(path: string): string | undefined {
  let current = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return resolve(realpathSync.native(current), ...rest.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      // A dangling symlink fails realpath with ENOENT too: follow the link itself so a
      // target that appears later cannot turn an in-Ticket path into an outside one.
      try {
        if (lstatSync(current).isSymbolicLink()) {
          current = resolve(dirname(current), readlinkSync(current))
          continue
        }
      } catch { /* The component does not exist; it is appended below. */ }
      const parent = dirname(current)
      if (parent === current) return undefined
      rest.push(basename(current))
      current = parent
    }
  }
}

/** Whether `target` is `root` or lies below it, after both are canonical. */
function within(target: string, root: string): boolean {
  const path = relative(root, target)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

/**
 * The capability roots of `ticket` at HEAD, or undefined when its workspace is not
 * established: without a canonical Ticket root every file-tool call is refused.
 */
export function capabilityRoots(ticket: Pick<Ticket, 'execution'>): CapabilityRoots | undefined {
  const directory = ticket.execution?.directory
  const ticketRoot = directory ? canonical(directory) : undefined
  return ticketRoot ? { ticket: ticketRoot } : undefined
}

/** A path the model named, resolved against the Worker's working directory. */
function pathOf(value: unknown, roots: CapabilityRoots): string | undefined {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) return undefined
  // The filesystem backend expands a leading `~` to the operator's home before resolving,
  // while resolve() here would treat it as a Ticket-relative name: refuse it instead.
  if (value.startsWith('~')) return undefined
  // Fail closed: an unresolvable path (symlink loop, unreadable ancestor) is not assumed
  // to stay under the Ticket just because its spelling does.
  return canonical(resolve(roots.ticket, value))
}

/** Refuses a path outside the Ticket's workspace. */
function outside(tool: string, path: string | undefined, roots: CapabilityRoots): CapabilityDenial | undefined {
  if (path === undefined) return { message: `Capability denied: ${tool} needs a valid path`, reason: 'invalidPath' }
  if (within(path, roots.ticket)) return undefined
  return { message: `Capability denied: ${tool} may not access "${path}" outside this Ticket`, reason: 'outsideTicket' }
}

/**
 * Refuses a glob pattern that could leave its search root: absolute patterns and
 * patterns with a `..` segment are not relative to the validated base.
 */
function patternRefusal(tool: string, pattern: unknown): CapabilityDenial | undefined {
  if (typeof pattern !== 'string' || pattern.trim() === '' || pattern.includes('\0'))
    return { message: `Capability denied: ${tool} needs a valid pattern`, reason: 'invalidPattern' }
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..'))
    return { message: `Capability denied: ${tool} pattern "${pattern}" may not leave this Ticket`, reason: 'outsideTicket' }
  return undefined
}

/**
 * Refuses a glob whose literal leading segments resolve outside the Ticket, such as
 * `link/**` where `link` is a symlink to the home directory. A wildcard ends the check:
 * the backend's own traversal decides the rest.
 */
function patternPrefixRefusal(tool: string, pattern: string, base: string, roots: CapabilityRoots): CapabilityDenial | undefined {
  let prefix = base
  for (const segment of pattern.split('/')) {
    if (/[*?[\]{}!]/.test(segment)) break
    prefix = resolve(prefix, segment)
    const resolved = canonical(prefix)
    if (!resolved) return { message: `Capability denied: ${tool} pattern "${pattern}" does not resolve`, reason: 'invalidPath' }
    if (!within(resolved, roots.ticket))
      return { message: `Capability denied: ${tool} pattern "${pattern}" may not leave this Ticket`, reason: 'outsideTicket' }
  }
  return undefined
}

/** Reads one string field of a tool's arguments object without trusting its shape. */
function field(args: unknown, name: string): unknown {
  return typeof args === 'object' && args !== null ? (args as Record<string, unknown>)[name] : undefined
}

/**
 * The structured refusal for one Worker tool call, or undefined when the call is within the
 * Ticket's capability set. Unknown tools are refused; `bash` and `pwsh` are not path-checked
 * here because their containment is the execution sandbox's job.
 */
export function capabilityDenial(tool: string, args: unknown, check: CapabilityCheck): CapabilityDenial | undefined {
  if (DENIED_TOOLS.has(tool))
    return { message: `Capability denied: ${tool} is not available to this Ticket's Worker`, reason: 'toolDenied' }
  const roots = check.roots
  switch (tool) {
    case 'read':
    case 'read_image':
    case 'write':
    case 'edit':
    case 'glob':
    case 'grep': {
      if (!roots) return { message: `Capability denied: ${tool} needs an established Ticket directory`, reason: 'noTicketDirectory' }
      if (tool === 'glob') {
        const bad = patternRefusal(tool, field(args, 'pattern'))
        if (bad) return bad
      }
      const optional = tool === 'glob' || tool === 'grep'
      const named = field(args, optional ? 'path' : 'file_path')
      if (named === undefined && !optional)
        return { message: `Capability denied: ${tool} needs a valid path`, reason: 'invalidPath' }
      const path = named === undefined ? roots.ticket : pathOf(named, roots)
      const refused = outside(tool, path, roots)
      if (refused) return refused
      return tool === 'glob' ? patternPrefixRefusal(tool, field(args, 'pattern') as string, path!, roots) : undefined
    }
    case 'orchestrator_read': {
      const resource = field(args, 'resource')
      if (typeof resource !== 'string' || resource.trim() === '')
        return { message: 'Capability denied: orchestrator_read needs a resource', reason: 'invalidResource' }
      if (resource.split('/').includes('..'))
        return { message: `Capability denied: orchestrator_read resource may not contain traversal segments (${resource})`, reason: 'invalidResource' }
      if (resource.startsWith('ticket/')) {
        const id = resource.split('/')[1]
        if (id !== check.ticketId)
          return { message: `Capability denied: orchestrator_read may not read another Ticket (${resource})`, reason: 'resourceDenied' }
      } else if (!EXECUTOR_RESOURCES.some(prefix => resource.startsWith(prefix))) {
        return { message: `Capability denied: orchestrator_read may not read "${resource}"`, reason: 'resourceDenied' }
      }
      return undefined
    }
    case 'subagent':
      return (check.depth ?? 0) >= MAX_SUBAGENT_DEPTH
        ? { message: `Capability denied: subagent depth limit (${MAX_SUBAGENT_DEPTH}) reached`, reason: 'depthLimit' } : undefined
    default:
      return UNPATHED_TOOLS.has(tool) || SELF_TOOLS.has(tool) ? undefined
        : { message: `Capability denied: ${tool} is not part of this Ticket's capability set`, reason: 'toolNotAllowed' }
  }
}

/**
 * The refusal message for one Worker tool call, or undefined when the call is within the
 * Ticket's capability set. Keeps the guard's allow/deny result and message unchanged.
 */
export function capabilityRefusal(tool: string, args: unknown, check: CapabilityCheck): string | undefined {
  return capabilityDenial(tool, args, check)?.message
}

/**
 * A read-only reviewer's host guard: only reads and searches under `root`, plus the
 * stateless todo and runtime-skill tools. Writes, shell, jobs, web, subagents and
 * application tools are refused by name; absolute paths and traversal leave no root.
 * This is a tool-surface guard in trusted code, not an OS boundary.
 */
export function reviewerCapabilityDenial(tool: string, args: unknown, root: string): CapabilityDenial | undefined {
  if (!REVIEWER_TOOLS.includes(tool))
    return { message: `Capability denied: ${tool} is not available to the reviewer`, reason: 'toolDenied' }
  if (!['read', 'read_image', 'glob', 'grep'].includes(tool)) return undefined
  const roots: CapabilityRoots = { ticket: root }
  if (tool === 'glob') {
    const bad = patternRefusal(tool, field(args, 'pattern'))
    if (bad) return bad
  }
  const optional = tool === 'glob' || tool === 'grep'
  const named = field(args, optional ? 'path' : 'file_path')
  if (named === undefined && !optional)
    return { message: `Capability denied: ${tool} needs a valid path`, reason: 'invalidPath' }
  const path = named === undefined ? root : pathOf(named, roots)
  const refused = outside(tool, path, roots)
  if (refused) return refused
  return tool === 'glob' ? patternPrefixRefusal(tool, field(args, 'pattern') as string, path!, roots) : undefined
}
