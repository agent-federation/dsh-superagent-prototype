/**
 * The page's entry module: as soon as the page has a document, mount the panel and start the capture's wait. Kept apart from
 * `view.tsx` so the capture harness can query what a checkout ships without running the app.
 */

/**
 * The operator line's rule for an approved save, for a base checkout that has no such module: `approval` followed by one colon
 * and the reason, which is the value `recordedApproval` in `src/app/mutation-guard.ts` reads and truncates.
 */
export const APPROVED_ORIGIN = /^approval:/

/**
 * The panel's own rule for the reason an approved save carries: `src/app/mutation-guard.ts`'s `recordedApproval` limits it to
 * the 500 characters a save keeps. The fixture view imports this module rather than the host's, so a base checkout that
 * already bundles the panel for a capture needs no host module it does not have.
 */
export const recordedApproval = (origin: unknown): string | undefined => {
  if (typeof origin !== 'string' || !APPROVED_ORIGIN.test(origin)) return undefined
  const text = origin.slice('approval:'.length).trim()
  return text === '' ? undefined : text.slice(0, 500)
}

/** Whether `origin` records an approved save's reason, with the same rule: the answer the panel asks it for. */
export const hasApprovalReason = (origin: unknown): boolean => recordedApproval(origin) !== undefined

/**
 * The two host modules a capture still reaches by value, stubbed for the page. A base checkout never resolves them — they are
 * reached only for their types — and the head reaches its settings view, which names the deployment fields setup reads and
 * the port the launch environment's wrapper reports. Both are data: the page runs no host code.
 */
export const NO_COMMANDS = new Proxy({}, { get: () => () => Promise.resolve({ code: 0, stdout: '', stderr: '' }) })
export const SETUP_FIELDS = { feishu: [], github: [] }
export const DEFAULT_LAUNCH_ENV_PORT = 4123

