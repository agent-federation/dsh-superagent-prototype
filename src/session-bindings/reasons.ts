/**
 * The static reason vocabulary of the host-owned session-bindings writer (design §3.4). A refusal carries exactly one of
 * these codes and never a free-form message built from Session content, so a log line can be read without trusting the
 * Session that produced it.
 */
export type BindingReason =
  | 'derivedSession'
  | 'not_an_orchestrator'
  | 'incompleteHeader'
  | 'outsideScopeRoot'
  | 'ambiguousMapping'
  | 'invalidMapping'
  | 'canonicalizationFailed'
  | 'malformedFile'
  | 'duplicateSessionEntries'
  | 'notRegularFile'
  | 'wrongOwner'
  | 'wrongMode'
  | 'conflictingBinding'
  | 'writeFailed'

/**
 * The reasons that are expected on a healthy host (§3.4): every worker Session produces `not_an_orchestrator` once, and a
 * subagent produces `derivedSession`. They are logged at debug level; every other reason is a warning for an operator.
 */
export const EXPECTED_REASONS: ReadonlySet<BindingReason> = new Set<BindingReason>(['derivedSession', 'not_an_orchestrator'])

/**
 * What the writer did for one Session: it appended the entry, found the identical entry already present, or refused with
 * one static reason and wrote nothing. A refused attempt can name both the refused Session and the Session that prevented
 * the write (`outsideScopeRoot` for a header refused before resolution; a Session refusal from a bind that resolved first).
 */
export type BindingOutcome =
  | { readonly kind: 'written'; readonly sessionId: string; readonly createdAt: string }
  | { readonly kind: 'idempotent'; readonly sessionId: string }
  | { readonly kind: 'refused'; readonly reason: BindingReason; readonly sessionId: string; readonly refusedSessionId?: string }
