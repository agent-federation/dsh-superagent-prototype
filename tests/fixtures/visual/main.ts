/**
 * The module the page actually runs: mount the panel, and report a failure to mount rather than leaving the capture waiting.
 * Apart from `entry.ts`, which is the fixture's data — the panel's rule for an approved save, and the host modules a capture
 * stands in for — so the harness can resolve that data for a host module without mounting anything twice.
 */
import { ready } from './view.tsx'

export { ready }
// The harness injects this bundle once the page exists, so the mount may start immediately. Without that harness (the script
// opened by hand) the page still renders, but nothing waits for it or reports its request log.
if (typeof document !== 'undefined' && typeof window.fetch === 'function') void ready().catch(error => { console.error(error) })
