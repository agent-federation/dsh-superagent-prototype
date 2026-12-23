/**
 * Task-aware routing: the task class the host derives for a new Ticket, and the route its worker Session is created from.
 * Both are pure functions of settings and stored facts, so a route can be resolved and tested without a live Session.
 *
 * The class is never taken from a model: no tool field sets it and nothing classifies text. It follows from
 * `direction.implementation_requested`, which the Policy already requires on every assessment and every routed decision, so a
 * Ticket cannot obtain a cheaper or stronger model by describing its work differently. `research` and `review` are reserved
 * classes without a host selector yet; they resolve like any other class but nothing derives them in this slice.
 */
import type { TaskKind } from '../core/index.ts'
import type { RoleModel, Settings } from '../policy.ts'

/**
 * The task class the host derives for work it accepts: `coding` when the direction established that implementation is requested,
 * and `other` for every other accepted request. `undefined` reads as not requested, which is `other`.
 */
export function taskOf(direction: { implementation_requested?: boolean } | null | undefined): TaskKind {
  return direction?.implementation_requested === true ? 'coding' : 'other'
}

/**
 * The route a new worker Session of a `task` class is created with, or `null` to leave it on `executor.model`: nothing while
 * routing is disabled, and the class's configured route when it has one.
 */
export function routeForTask(settings: Pick<Settings, 'executor'>, task: TaskKind | undefined): RoleModel | null {
  const routing = settings.executor.routing
  if (!routing.enabled || task === undefined) return null
  return routing.tasks[task] ?? null
}

/**
 * The route to store on a Ticket when the host accepts it, resolved once so that every later worker Session of that Ticket is
 * created the same way however the settings change meanwhile. `null` stores no route.
 */
export function ticketRoute(settings: Pick<Settings, 'executor'>, direction: { implementation_requested?: boolean } | null | undefined):
{ task: TaskKind; route: RoleModel | null } {
  const task = taskOf(direction)
  return { task, route: routeForTask(settings, task) }
}

/**
 * The route a worker Session of `ticket` is created with: the one stored with its Execution, else `executor.model`. A Ticket
 * accepted before routing existed, or while it was disabled, has no stored route and keeps the role model.
 */
export function sessionRoute(settings: Pick<Settings, 'executor'>, execution: { route?: RoleModel } | undefined): RoleModel | null {
  return execution?.route ?? settings.executor.model
}
