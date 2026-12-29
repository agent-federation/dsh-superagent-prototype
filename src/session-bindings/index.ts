/**
 * The host-owned session-bindings writer (#331, design record `docs/design/host-session-bindings-writer.md`, §0): the
 * orchestrator's binding in the host-owned `session-bindings.json`, written by the host from its own Session header and
 * operator-owned configuration.
 *
 * It is host code, not a tool and not a route (§1.2): nothing here registers a tool, a management route or a plugin CLI
 * subcommand, and no Session can reach it. It creates no key, trust entry, token or profile, calls no network, spawns
 * nothing and grants no authority: a binding says which named principal the orchestrator Session is, and nothing about what
 * it may do. The one effect it has on the host is appending the orchestrator's entry, or confirming an identical one, under
 * a regular-file, `0600`, `0700`-parent, temp-file-plus-`rename` contract (§4). The only deletions in its file surface are
 * its own temporary file after a failed write; no code here removes an entry (§8.3, owner decision on §8.1 row 3).
 *
 * Its dependencies are the Session header, the mark and the path, so it is tested with a temp directory and no DSH context
 * (§1.3 option A). The `agent/created` adapter lives in `src/app/session-bindings.ts`.
 */
import { markIdentityProblem, type ExactOverride, type LoadedConfig, type WriterConfig } from './config.ts'
import { applyBinding, prepareBinding, type BindingEntry, type FileContext, type PreparedWrite } from './file.ts'
import { nodeBindingFs } from './node-fs.ts'
import type { BindingOutcome, BindingReason } from './reasons.ts'
import { resolveSession, type BindingHeader, type Identity } from './resolve.ts'

/**
 * How a decided bind reaches the file: `bind` writes, and `dryRun` receives exactly what would be written (the owner's
 * `--dry-run` decision on §8.1 row 4) through the same validation path. A test may pass a file system whose write fails
 * (§7 row 23).
 */
export interface BindOptions {
  readonly fs?: FileContext['fs']
}

/** What the writer needs from the host: the validated configuration, the uid it writes as, and its clock. */
export interface WriterOptions {
  readonly config: LoadedConfig
  /** The host config root: the directory that holds `agent-federation/` (§4.1). */
  readonly configRoot: string
  readonly uid: number
  /** The clock: the `createdAt` of a new entry and the instant an override expires against. */
  readonly now: () => number
}

/**
 * The writer as the `agent/created` adapter uses it: `bind(header)` — the lifecycle path — and `dryRun(header)`, which
 * validates exactly as `bind` does and reports what `bind` would do without writing. It never throws: every refusal,
 * every configuration problem and every I/O failure is an outcome.
 */
export interface SessionBindingsWriter {
  /** Whether the writer runs; when disabled it has no path and reads and writes nothing (§1.4). */
  readonly enabled: boolean
  /** The validated configuration, or undefined when the writer is disabled. */
  readonly settings: WriterConfig | undefined
  /** The exact override, when the configuration has one, so the operator can be told whether and until when it applies. */
  readonly override: ExactOverride | undefined
  /**
   * One bind attempt for one Session header (§3.2). It never throws and never fails Session creation (§7 row 28): an
   * unexpected failure is reported as `writeFailed`.
   */
  bind(header: BindingHeader, options?: BindOptions): BindingOutcome
  /** What `bind` would do, through the same validation path, with nothing written (§8.1 row 4). */
  dryRun(header: BindingHeader): PreparedWrite & { readonly sessionId?: string; readonly override?: true }
}

/**
 * Build the writer from a validated configuration (design §1.3). A disabled configuration builds a writer that is inert: it
 * holds no path and therefore cannot touch a file.
 */
export function createSessionBindingsWriter(options: WriterOptions): SessionBindingsWriter {
  const { config, configRoot, uid } = options
  const settings = config.enabled ? config : undefined
  /** The header's id, or undefined when it cannot be read at all (a getter that throws, a value of the wrong type). */
  const idOf = (header: BindingHeader): string | undefined => { try { return typeof header.sessionId === 'string' ? header.sessionId : undefined } catch { return undefined } }

  /** Steps 2–5 and 7 of §3.2: the Session decision, with the identity cross-check that keeps the file readable by its consumer. */
  const decide = (header: BindingHeader): { readonly kind: 'bind'; readonly sessionId: string; readonly identity: Identity; readonly override: boolean }
    | { readonly kind: 'refuse'; readonly reason: BindingReason } => {
    const decision = resolveSession(header, { mark: settings!.mark, override: settings!.override, now: options.now() })
    if (decision.kind === 'refuse') return decision
    // §3.2 step 7 and §5.1 as settled by #331: the writer must not produce a file its own reader rejects as
    // AMBIGUOUS_PRINCIPAL, and not one it rejects as UNTRUSTED_PRINCIPAL either. Either is refused as `invalidMapping` (§3.4).
    if (markIdentityProblem(decision.identity)) return { kind: 'refuse', reason: 'invalidMapping' }
    return { kind: 'bind', sessionId: decision.sessionId, identity: decision.identity, override: decision.override }
  }

  const context = (now: number, fs: FileContext['fs']): FileContext =>
    ({ configRoot, path: settings!.path, uid, now, fs: fs ?? nodeBindingFs })

  return {
    enabled: settings !== undefined,
    get settings() { return settings },
    get override() { return settings?.override },
    bind(header, { fs } = {}): BindingOutcome {
      try {
        if (!settings) return { kind: 'refused', reason: 'disabled', sessionId: '' }
        // The id is read inside the try: a header that cannot be read is a failed attempt, not an exception.
        const decided = decide(header)
        if (decided.kind === 'refuse') return { kind: 'refused', reason: decided.reason, sessionId: idOf(header) ?? '' }
        const attempt = context(options.now(), fs ?? nodeBindingFs)
        // The preparation first, so the explicit override's marker (§2.5) can be part of the outcome a test and the log read.
        const prepared = prepareBinding(attempt, decided.sessionId, decided.identity)
        const createdAt = new Date(attempt.now).toISOString()
        const result = prepared.kind === 'append' ? applyBinding(attempt, decided.sessionId, decided.identity) : prepared
        const override = decided.override ? { override: true as const } : {}
        switch (result.kind) {
          case 'written': return { kind: 'written', sessionId: decided.sessionId, createdAt, ...override }
          case 'noop': return { kind: 'idempotent', sessionId: decided.sessionId }
          // The rename committed; the entry is on disk and the writer says so rather than claiming nothing happened (§4.4).
          case 'committed': return { kind: 'committed', sessionId: decided.sessionId, createdAt, ...override }
          case 'refuse': return { kind: 'refused', reason: result.reason, sessionId: decided.sessionId }
          // A prepared attempt is `append`; the file contract's own write result never reaches this switch otherwise.
          default: return { kind: 'refused', reason: 'writeFailed', sessionId: decided.sessionId }
        }
      } catch {
        // Nothing escapes a bind: the event that called it must resolve (§3.4 `writeFailed`, §7 row 28).
        return { kind: 'refused', reason: 'writeFailed', sessionId: idOf(header) ?? '' }
      }
    },
    dryRun(header) {
      try {
        if (!settings) return { kind: 'refuse', reason: 'disabled' }
        const decided = decide(header)
        if (decided.kind === 'refuse') return { kind: 'refuse', reason: decided.reason }
        const prepared = prepareBinding(context(options.now(), nodeBindingFs), decided.sessionId, decided.identity)
        return { ...prepared, sessionId: decided.sessionId, ...(decided.override ? { override: true as const } : {}) }
      } catch {
        return { kind: 'refuse', reason: 'writeFailed' }
      }
    },
  }
}

/**
 * The writer's boot line, for the deployment to log once: whether it runs, the mark it holds and the file it maintains.
 * It names no secret — the mark holds none — and no Session text.
 */
export function describeSettings(config: LoadedConfig): string {
  if (!config.enabled) return 'session bindings: disabled'
  return `session bindings: enabled, orchestrator preset ${config.mark.preset} at ${config.mark.configuredRoot} for ${config.mark.principal}; file ${config.path}`
}

/** The `sessionBindings` block as written in the deployment file or the operator CLI's file. */
export { SessionBindingsSchema, loadSessionBindings, expiryOf, markIdentityProblem, defaultConfigRoot, canonicalRoot, bindingsDirectory,
  BINDINGS_DIRECTORY, BINDINGS_DEFAULT_PATH, BINDINGS_FILE, HOST_WRITER, MAX_BINDINGS_BYTES, ORCHESTRATOR_KIND } from './config.ts'
export type { ExactOverride, LoadContext, LoadedConfig, OrchestratorMark, SessionBindingsInput, WriterConfig } from './config.ts'
export { EXPECTED_REASONS } from './reasons.ts'
export type { BindingOutcome } from './reasons.ts'
export type { PreparedWrite, WriteResult } from './file.ts'
export { contains, resolveSession } from './resolve.ts'
export type { BindingHeader, Identity, Resolution, ResolutionConfig } from './resolve.ts'
export { operatorIo, runOperator } from './operator.ts'
export type { OperatorIo } from './operator.ts'
export { nodeBindingFs, statOf, failAt, failingFs } from './node-fs.ts'
