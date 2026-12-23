/**
 * Host-only directory layout of the U16-C Worker sandbox (docs/design/issue-35-security-hardening-design.en.md, U16-C
 * specification revision 13). One fixed-size `BROKER_FS` holds every host-owned broker file: per-Assignment
 * mirrors, staging mirrors, temporary push repositories, incoming bundles, operation records and quarantine.
 *
 * Unix domain socket paths are limited to 108 bytes including the terminating NUL, while the real deployment's
 * `BROKER_FS` path plus a 32-hex Assignment id is longer than that. Socket files therefore live under a short
 * per-user runtime root (`/run/user/<uid>/dsh-broker/<assignmentId>/...`) on tmpfs; all data files stay under
 * `BROKER_FS`.
 *
 * Only two subdirectories are ever mounted into a Worker container, both read-only:
 * - `<runtime>/<assignment>/socket/` -> `/run/dsh-broker` (contains only `broker.sock`);
 * - `<brokerFs>/<assignment>/git/`     -> `/run/dsh-git`     (contains only `origin.git`).
 * Everything under `<brokerFs>/<assignment>/work/`, `operations/` and `quarantine/` stays host-only.
 */
import { join } from 'node:path'

/** Where the broker socket directory is mounted inside the Worker container. */
export const BROKER_DESTINATION = '/run/dsh-broker'
/** Where the read-only Assignment mirror is mounted inside the Worker container. */
export const MIRROR_DESTINATION = '/run/dsh-git'
/** Name of the broker socket inside its mounted directory. */
export const BROKER_SOCKET_NAME = 'broker.sock'
/** Name of the mirrored repository inside the mounted mirror directory. */
export const MIRROR_NAME = 'origin.git'
/**
 * The container's existing writable tmpfs. The container root filesystem is read-only, so the
 * capability and shell scratch files live here; the capability file is mode 0400 and verified by
 * the bootstrap before any Worker code runs. This path is inside the attested rootless container,
 * never on the host.
 */
export const CONTAINER_TMP_DIRECTORY = '/tmp' // NOSONAR(S5443): container-private tmpfs, never a host directory
/** Where the per-Assignment capability is delivered inside the container's existing `/tmp` tmpfs. */
export const CAPABILITY_PATH = `${CONTAINER_TMP_DIRECTORY}/dsh-capability`
/**
 * Where the non-secret Assignment binding (Ticket/Assignment generations, grant identity, scope) is
 * delivered inside the container's `/tmp` tmpfs. It names authority, it does not grant it: the
 * broker compares it with the host grant authority and its current Ticket state on every request.
 */
export const BINDING_PATH = `${CONTAINER_TMP_DIRECTORY}/dsh-binding`
/** Host directory names directly under `BROKER_FS`. */
export const OPERATIONS_DIRECTORY = 'operations'
export const QUARANTINE_DIRECTORY = 'quarantine'
/** Directory name of the short per-user socket root under `/run/user/<uid>`. */
export const SOCKET_ROOT_NAME = 'dsh-broker'
/** Default short socket root for the current service uid. */
export const defaultSocketRoot = (uid = typeof process.getuid === 'function' ? process.getuid() : 0): string =>
  `/run/user/${uid}/${SOCKET_ROOT_NAME}`

/** A container-visible read-only bind mount. */
export interface BrokerMount {
  source: string
  target: string
  readOnly: true
}

/** Every host path of one Assignment's broker state. */
export interface AssignmentLayout {
  assignmentId: string
  /** Data root under BROKER_FS (never mounted as a whole). */
  root: string
  /** Short runtime root under the socket root (tmpfs). */
  runtimeRoot: string
  /** Host directory mounted read-only at /run/dsh-broker; contains only broker.sock. */
  socketDirectory: string
  socketPath: string
  /** Host-only internal socket between the peer-identity helper and the broker. */
  internalSocket: string
  /** Host directory mounted read-only at /run/dsh-git; contains only origin.git. */
  gitDirectory: string
  mirror: string
  /** Never mounted into the container. */
  work: string
  control: string
  helperSecret: string
  tmp: string
}

/**
 * Validates one path segment used under a broker root. Assignment ids are internal generated keys;
 * anything outside the conservative alphabet is refused instead of being escaped or hashed, so a
 * layout path is always exactly interpretable.
 */
export function safeSegment(value: string, what = 'assignment id'): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error(`Invalid ${what} for a broker path segment: ${JSON.stringify(value)}`)
  return value
}

/** The fixed-size host filesystem the broker owns, and the layout of each Assignment inside it. */
export class BrokerLayout {
  readonly brokerFs: string
  readonly socketRoot: string
  readonly operations: string
  readonly quarantine: string

  constructor(brokerFs: string, socketRoot: string = defaultSocketRoot()) {
    if (!brokerFs.startsWith('/')) throw new Error('BROKER_FS must be an absolute path')
    if (!socketRoot.startsWith('/')) throw new Error('The broker socket root must be an absolute path')
    this.brokerFs = brokerFs
    this.socketRoot = socketRoot
    this.operations = join(brokerFs, OPERATIONS_DIRECTORY)
    this.quarantine = join(brokerFs, QUARANTINE_DIRECTORY)
  }

  /** The host-only path tree of one Assignment. */
  forAssignment(assignmentId: string): AssignmentLayout {
    const id = safeSegment(assignmentId)
    const root = join(this.brokerFs, id)
    const runtimeRoot = join(this.socketRoot, id)
    const socketDirectory = join(runtimeRoot, 'socket')
    const gitDirectory = join(root, 'git')
    const work = join(root, 'work')
    const control = join(work, 'control')
    return {
      assignmentId: id,
      root,
      runtimeRoot,
      socketDirectory,
      socketPath: join(socketDirectory, BROKER_SOCKET_NAME),
      internalSocket: join(runtimeRoot, 'internal.sock'),
      gitDirectory,
      mirror: join(gitDirectory, MIRROR_NAME),
      work,
      control,
      helperSecret: join(control, 'helper-secret'),
      tmp: join(work, 'tmp'),
    }
  }

  /** The two read-only mounts a Worker container gets from this Assignment's layout. */
  mounts(layout: AssignmentLayout): BrokerMount[] {
    return [
      { source: layout.socketDirectory, target: BROKER_DESTINATION, readOnly: true },
      { source: layout.gitDirectory, target: MIRROR_DESTINATION, readOnly: true },
    ]
  }
}
