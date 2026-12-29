/** Per-instance fleet capacity view (`docs/023-fleet-capacity.md`, section 2): what this instance alone can report about its slots. */
import type { Deployment, Machine } from '../../deployment.ts'
import type { Health } from '../../sources/host.ts'
import type { SetupProblem } from '../../setup.ts'
import type { Store } from '../store.ts'
import { executorLoad, type ExecutorLoad } from './tickets.ts'

/** The payload's schema, which the host aggregate reads to know how to interpret an instance. */
export const INSTANCE_CAPACITY_SCHEMA = 'dsh-fleet-instance-capacity/v1'
/** The health entries the route summarizes: the GitHub Source, stored work, relays and notices (`docs/006`, health entries). */
export const CAPACITY_HEALTH_ENTRIES = ['github', 'delivery', 'relay', 'notice'] as const
export type CapacityState = 'starting' | 'ready' | 'paused' | 'error'
export type CapacityHealthState = CapacityState | 'off'
export interface InstanceCapacity {
  schema: typeof INSTANCE_CAPACITY_SCHEMA
  instance: {
    /** The configured instance id, or `null` when the deployment names none: the route never invents one. */
    id: string | null
    mode: 'repo' | 'org'
    /** The watched `owner/name` in repository mode, the watched owner in organization mode, `null` before setup resolves it. */
    target: string | null
    service: { state: CapacityState; port: number }
    load: ExecutorLoad & { maxWorkers: number; available: number }
    paused: boolean
    /** The blocker a host aggregate must treat as hard, as the two facts it needs: never the detail text, which may quote a value. */
    setup_problem: { place: string; code: string } | null
    health: Record<typeof CAPACITY_HEALTH_ENTRIES[number], CapacityHealthState>
    /** No provider quota is observable in this slice, so the state is `unknown` and the route invents no amount (`docs/023`, section 7). */
    budget: { state: 'unknown'; remaining: null; source: null }
  }
}
/** The instance facts the route reports besides the Store's settings: who the runtime is, not what the host measures. */
export interface CapacityInstance {
  /** The loopback port the management API is served on. */
  readonly port: number
  /** The configured instance id; `null` when the deployment names none. */
  readonly id: string | null
  /** This process's own health entry: `starting` until startup finishes, `error` once it stopped. */
  readonly runtime?: { get(): Health | undefined } | undefined
}
export interface CapacityHost {
  /** The settings that hold the slot count, and the Tickets `executorLoad` counts as queued. */
  readonly store: Pick<Store, 'settings' | 'tickets'>
  readonly executor: { activeCount(): number }
  readonly health: Record<string, Health>
  readonly machine: Machine
  configured(): boolean
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly capacity: CapacityInstance
}
/**
 * The configured instance id: the `DSH_SUPERAGENT_INSTANCE` seed a deployment sets, else the profile the process runs
 * under, which `dsh --profile <profile>` names in `DSH_PROFILE` (the deployment guide's start command). Neither is read from
 * a secret. An instance that names neither reports `null` rather than inventing a name from a state path.
 */
export function instanceId(env: Record<string, string | undefined>): string | null {
  const configured = env.DSH_SUPERAGENT_INSTANCE?.trim() || env.DSH_PROFILE?.trim()
  return configured ? configured : null
}
/** The id the route reports: `instanceId` read from this process, when the deployment names no id of its own. */
export const processInstanceId = (): string | null => instanceId(process.env)
/** The free slots of one instance: `maxWorkers - running - queued`, clamped at zero (`docs/023`, section 2). */
export function availableSlots(maxWorkers: number, running: number, queued: number): number {
  return Math.max(0, maxWorkers - running - queued)
}
/**
 * One health entry as the state a dispatcher reads; an entry no part has claimed, such as an absent Source, is `off`, and
 * so is a part this profile deliberately does not load, which is as undispatchable as no part at all — never a fault.
 */
function capacityState(health: Health | undefined): CapacityHealthState {
  return health === undefined || health.state === 'absent' ? 'off' : health.state
}
/** The setup problem as a place and a code: the two facts a host aggregate needs, never the detail text, which may quote a value. */
const problemOf = (problem: SetupProblem | undefined) => problem ? { place: problem.place, code: problem.code } : null

/**
 * Build the `GET /orchestrator/api/capacity` payload for this instance. It is read-only, needs only the ordinary inspection
 * scope, and carries no token, provider key, prompt text, credential file or host path; host CPU/RAM/disk and any budget
 * ledger belong to the fleet aggregate (`docs/023`, sections 3 and 7), which runs outside this repository.
 */
export function capacityView(host: CapacityHost): InstanceCapacity {
  const settings = host.store.settings()
  // Before setup resolves, the deployment is unreadable: the route still answers, with no target and the problem it waits on.
  const deployment = host.configured() ? host.deployment : undefined
  const runtime = capacityState(host.capacity.runtime?.get())
  // `starting` until startup finishes and `error` once the runtime stopped are both undispatchable; a host that mounts no
  // runtime entry is one this route is already answering from, so its service state is `ready`.
  const state: CapacityState = runtime === 'error' ? 'error' : runtime === 'starting' || !host.configured() ? 'starting' : 'ready'
  const load = executorLoad(host.store, host.executor.activeCount())
  return { schema: INSTANCE_CAPACITY_SCHEMA, instance: {
    id: host.capacity.id,
    mode: deployment?.organization ? 'org' : 'repo',
    target: deployment ? deployment.repository || deployment.organization || null : null,
    service: { state, port: host.capacity.port },
    load: { ...load, maxWorkers: settings.executor.maxWorkers,
      available: availableSlots(settings.executor.maxWorkers, load.running, load.queued) },
    paused: settings.paused,
    setup_problem: problemOf(host.setupProblem),
    health: { github: capacityState(host.health.github), delivery: capacityState(host.health.delivery),
      relay: capacityState(host.health.relay), notice: capacityState(host.health.notice) },
    budget: { state: 'unknown', remaining: null, source: null },
  } }
}
