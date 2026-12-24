/**
 * One-shot remote-execution boundary of `docs/design/worker-runtime-adr.md`.
 *
 * A `RemoteExecutionBackend` runs one bounded, non-interactive task and returns exactly what the
 * backend produced. It is not a Worker session: it takes no LLM credentials, has no streaming,
 * workspace or credential broker, and never decides whether a result is acceptable. The caller
 * owns the request bytes and the decision; this module owns neither.
 */

/** One bounded submission. `requestBytes` are the exact bytes the backend must deliver. */
export interface RemoteExecutionRequest {
  /** Stable id of this execution, as the request bytes name it. */
  readonly executionId: string
  /** Stable task id, as the request bytes name it. */
  readonly taskId: string
  /** The exact request-line bytes, including at most one terminating LF. */
  readonly requestBytes: Uint8Array
}

/**
 * What the backend observed. `responseBytes` is the raw protocol output, not a re-serialization:
 * a verifier recomputes digests over these bytes and never over a parsed object.
 */
export interface RemoteExecutionObservation {
  readonly requestBytes: Uint8Array
  readonly responseBytes: Uint8Array
  readonly stderrBytes: Uint8Array
  /** Process exit code, or null when the process did not exit normally. */
  readonly exitCode: number | null
  /** Whether the backend's own deadline ended the process. */
  readonly timedOut: boolean
}

export interface RemoteExecutionOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** A backend that runs one bounded request per call; it never retries or schedules. */
export interface RemoteExecutionBackend {
  /** Backend identity, such as `fer-m2a`. It is not a provider attestation. */
  readonly id: string
  execute(request: RemoteExecutionRequest, options?: RemoteExecutionOptions): Promise<RemoteExecutionObservation>
}
