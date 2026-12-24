/**
 * The page's entry module: as soon as the page has a document, mount the panel and start the capture's wait. Kept apart from
 * `view.tsx` so the capture harness can query what a checkout ships without running the app.
 */
import { ready } from './view.tsx'

export { ready }
// The harness injects this bundle once the page exists, so the mount may start immediately. Without that harness (the
// script opened by hand) the page still renders, but nothing waits for it or reports its request log.
if (typeof document !== 'undefined' && typeof window.fetch === 'function') void ready().catch(error => { console.error(error) })
