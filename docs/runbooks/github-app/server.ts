/**
 * Local GitHub App manifest flow for the Agent Federation superagent.
 *
 * Serves the manifest page and exchanges the one-time `code` GitHub redirects
 * back for the app id, slug, private key, webhook secret and client secret.
 * The page binds to loopback by default; set GITHUB_APP_FLOW_HOST=0.0.0.0 only
 * when the browser runs on another machine, and remember the page can display
 * credentials while it is open.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = import.meta.dir
const HOST = process.env.GITHUB_APP_FLOW_HOST ?? '127.0.0.1'
const PORT = Number(process.env.GITHUB_APP_FLOW_PORT ?? '8765')
const ORG = process.env.GITHUB_APP_ORG ?? 'agent-federation'
const PUBLIC_WEBHOOK = process.env.GITHUB_WEBHOOK_URL ?? 'https://fleet.zae.life/github/webhook'
const TEMPLATE = readFileSync(join(ROOT, 'manifest.json'), 'utf8')

const html = (text: string, status = 200): Response =>
  new Response(text, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })

const esc = (value: unknown): string =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

/** The manifest is rendered against the URL the browser actually used, so a LAN callback also returns here. */
function manifestFor(requestUrl: URL): unknown {
  const manifest = JSON.parse(TEMPLATE) as { hook_attributes: { url: string; active: boolean } }
  manifest.hook_attributes.url = PUBLIC_WEBHOOK
  return { ...manifest, redirect_url: `${requestUrl.protocol}//${requestUrl.host}/callback` }
}

function page(requestUrl: URL): Response {
  const body = readFileSync(join(ROOT, 'index.html'), 'utf8').replaceAll('agent-federation', ORG)
  return html(body.replace('https://fleet.zae.life/github/webhook', PUBLIC_WEBHOOK))
}

function credentialsPage(payload: Record<string, unknown>): Response {
  const slug = typeof payload.slug === 'string' ? payload.slug : ''
  const install = slug ? `https://github.com/apps/${encodeURIComponent(slug)}/installations/new` : 'https://github.com/settings/installations'
  const entries = Object.entries(payload)
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
    .map(([key, value]) => `<tr><th>${esc(key)}</th><td><code>${esc(value)}</code></td></tr>`)
    .join('\n')
  return html(`<!doctype html><meta charset="utf-8"><title>GitHub App created</title>
    <style>body{background:#080d18;color:#e8eefc;font:15px/1.5 ui-sans-serif,system-ui;margin:40px auto;max-width:980px;padding:0 20px}
    h1{font-size:26px}code{color:#5eead4;overflow-wrap:anywhere;white-space:pre-wrap}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:8px;border-bottom:1px solid #22314f;vertical-align:top}
    .warn{border-left:3px solid #f59e0b;background:#1a1408;padding:12px;color:#f6d9a2}a{color:#5eead4}</style>
    <h1>GitHub App created</h1>
    <p class="warn">These values are shown once. Copy the webhook secret to the DSH credential store and the app id/installation id to the superagent settings. Do not commit or paste them into an issue, PR or chat.</p>
    <p>Install the App on the organization: <a href="${esc(install)}">${esc(install)}</a></p>
    <table>${entries}</table>`)
}

async function exchange(code: string): Promise<Response> {
  const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
  })
  const text = await response.text()
  if (!response.ok) return html(`<p>GitHub refused the manifest conversion (${response.status}).</p><pre>${esc(text.slice(0, 4000))}</pre>`, 502)
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(text) as Record<string, unknown>
  } catch {
    return html(`<p>Failed to parse GitHub's response as JSON.</p><pre>${esc(text.slice(0, 4000))}</pre>`, 502)
  }
  return credentialsPage(payload)
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/') return page(url)
    if (url.pathname === '/manifest.json') return Response.json(manifestFor(url), { headers: { 'cache-control': 'no-store' } })
    if (url.pathname === '/avatar.svg') return new Response(Bun.file(join(ROOT, 'avatar.svg')))
    if (url.pathname === '/avatar.png') return new Response(Bun.file(join(ROOT, 'avatar.png')))
    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code')
      return code ? exchange(code) : html('<p>Missing code from GitHub.</p>', 400)
    }
    return new Response('not found', { status: 404 })
  },
})

console.log(`GitHub App manifest flow: http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/`)
console.log(`Organization: ${ORG}; webhook: ${PUBLIC_WEBHOOK}`)
