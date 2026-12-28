/**
 * Why a peer-identity helper that exited before publishing its socket failed, for an operator reading the log.
 *
 * `dsh-peer-helper` reports its own setup failures on stderr, but a signal leaves it silent and the parent sees only
 * an exit code of `null`. The two setup failures the helper cannot report are the socket path it was given: a Unix
 * socket path that does not fit `sun_path` (108 bytes including the terminating NUL) and a directory it cannot bind
 * in. Both are checkable from the parent, and naming them turns "exited with code null" into a cause.
 */
export interface HelperStartFailure {
  /** The absolute socket path and internal socket path the helper was started with. */
  socketPath: string
  internalSocket: string
  socketDirectory: string
  /** The exit outcome the parent saw (`null` for a signal). */
  code: number | null
  /** Whatever the helper managed to write to stderr. */
  stderr: string
}

/** The longest Unix socket path the kernel accepts, excluding the terminating NUL. */
export const MAX_SOCKET_PATH_BYTES = 107

/**
 * A sentence naming the likely cause of a helper that never published its socket, or `undefined` when neither check
 * explains it (the caller then reports the exit code and stderr it has).
 */
export function helperStartFailure(failure: HelperStartFailure): string | undefined {
  const { socketPath, internalSocket, socketDirectory, code, stderr } = failure
  const ended = code === null ? 'was stopped by a signal' : `exited with code ${code}`
  const detail = stderr.trim() !== '' ? `: ${stderr.trim()}` : ' and wrote nothing to stderr'
  for (const [what, path] of [['listen socket', socketPath], ['internal socket', internalSocket]] as const) {
    if (Buffer.byteLength(path, 'utf8') > MAX_SOCKET_PATH_BYTES)
      return `The peer helper ${ended}${detail}. Its ${what} path is ${Buffer.byteLength(path, 'utf8')} bytes, above the `
        + `${MAX_SOCKET_PATH_BYTES}-byte limit for a Unix socket path, so bind() fails before the socket is published; `
        + `move the broker socket root to a shorter directory (${path})`
  }
  if (code === null)
    return `The peer helper ${ended}${detail} before it published ${socketPath}. Check that ${socketDirectory} exists, is `
      + 'writable by the service user, and that its filesystem is not mounted without Unix socket support (such as noexec '
      + 'or an inert seccomp profile)'
  return undefined
}
