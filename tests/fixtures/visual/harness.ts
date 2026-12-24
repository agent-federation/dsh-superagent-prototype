/**
 * The visual capture harness for the panel's UI, run on Node alone by `scripts/visual/capture.mjs`: no DSH host, no
 * Playwright, no headless-browser package, no network. It renders the real panel components over the checked-in fixture page
 * (`entry.ts` → `view.tsx`, `api.ts`) inside an installed Chrome/Chromium driven over the DevTools Protocol, and
 * screenshots the result.
 *
 * The harness sits outside the TypeScript project: it bundles the panel's own `.tsx` sources with esbuild (which tsdown and
 * vitest already ship), so one command captures whatever a checkout contains — a PR base as readily as a PR head — and the
 * package gains no dependency. Its own functions are plain JavaScript with type annotations only, so Node's type stripping
 * runs them without a build.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { launch } from './capture-browser.ts'
import { pngHeader } from './png.ts'
import { designTokens } from './theme.ts'

/** The one scenario every capture shows: the Source settings page, Chinese, light, at 1440×900, in its default state. */
export const SCENARIO = { viewport: { width: 1440, height: 900 }, locale: 'zh', theme: 'light' }

/** The browser paths a capture tries, in order: an explicit setting, an installed Playwright build, then system names. */
export function browserCandidates(environment) {
  const listen = value => (value || '').split(':').filter(Boolean)
  return [
    ...listen(environment.DSH_VISUAL_BROWSER),
    ...listen(environment.CHROME_PATH),
    ...playwrightChromium(environment.HOME, tmpdir()),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
    '/usr/local/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
}

/** The Chromium builds a Playwright `ms-playwright` cache holds, newest first, so a runner that has one reuses it. */
function playwrightChromium(...roots) {
  const found = []
  for (const root of roots) {
    if (!root) continue
    for (const base of [join(root, '.cache', 'ms-playwright'), join(root, 'Library', 'Caches', 'ms-playwright'),
      join(root, 'AppData', 'Local', 'ms-playwright')]) {
      if (!existsSync(base)) continue
      for (const name of readdirSync(base).filter(name => name.startsWith('chromium')).sort().reverse()) {
        for (const binary of ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
          join('chrome-win', 'chrome.exe')]) {
          const path = join(base, name, binary)
          if (existsSync(path)) found.push(path)
        }
      }
    }
  }
  return found
}

/**
 * The helpers the capture harness relies on, named so a test can hold the scenario to them without a browser: Node's
 * built-ins, the project's bundler, and no Playwright or other headless-browser package.
 */
export const helpers = {
  nodeBuiltins: ['node:child_process', 'node:fs', 'node:fs/promises', 'node:http', 'node:os', 'node:path', 'node:url'],
  bundler: 'esbuild',
}

/** Capture the scenario from one checkout, writing the PNG (and, when asked, the request log). */
export async function capture(request) {
  const { root, browser, out, log = false, verbose = false } = request
  assertCheckout(root)
  const entry = entryOf(root)
  const page = buildPage(root, entry)
  const { server, url } = await serve(page)
  let point
  try {
    point = await launch(browser, { verbose })
    await point.page.goto(`${url}?locale=${SCENARIO.locale}&theme=${SCENARIO.theme}`)
    await point.page.waitFor('the Source settings card', 'document.querySelector("#dt-source-github .dt-card-title") !== null')
    await point.page.settle()
    const state = await point.page.evaluate(
      '({ ready: window.__visualCapture.ready, requests: window.__visualCapture.probe.requests })')
    if (!state.ready) throw new Error('the panel fixture reported itself not ready')
    const writes = state.requests.filter(request => !request.startsWith('GET '))
    if (writes.length) throw new Error(`the page tried to change state during a read-only capture: ${writes.join(', ')}`)
    const png = await point.page.screenshot()
    // The capture proves the scenario by its own bytes: the viewport's size and an opaque colour type.
    const header = pngHeader(png)
    if (header.width !== SCENARIO.viewport.width || header.height !== SCENARIO.viewport.height || header.bitDepth !== 8) {
      throw new Error(`the screenshot is ${header.width}×${header.height} at ${header.bitDepth} bits, not the scenario's viewport`)
    }
    mkdirSync(dirname(out), { recursive: true })
    await writeFile(out, png)
    if (log) {
      await writeFile(`${out}.json`, `${JSON.stringify({ ...SCENARIO, root, entry: relative(root, entry), requests: state.requests }, null, 2)}\n`)
    }
    return { out, bytes: png.byteLength, requests: log ? state.requests : undefined, entry: relative(root, entry) }
  } finally {
    if (point) await point.close()
    await new Promise(done => server.close(() => done()))
  }
}

/** Serve the page from a loopback origin for the length of one capture; the page itself loads nothing else. */
function serve(page) {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    if (path === '/' || path === '/index.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page)
      return
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
  })
  return new Promise(done => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      done({ server, url: `http://127.0.0.1:${port}/` })
    })
  })
}

/**
 * Bundle the panel and the fixture page into one self-contained HTML document: the panel's stylesheet is inlined (`?raw`
 * imports resolve to its text, as tsdown and vitest do) and the theme tokens are written into the head.
 */
export function buildPage(root, entry) {
  const require = createRequire(join(root, 'package.json'))
  const esbuild = require('esbuild')
  const styles = readFileSync(join(root, 'src/client/client.css'), 'utf8')
  const { text, errors } = esbuild.build({
    entryPoints: [entry], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022', jsx: 'automatic',
    minify: false, legalComments: 'none', logLevel: 'silent', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'panel-stylesheet',
      setup(build) {
        build.onResolve({ filter: /\?raw$/ }, args => ({ path: join(args.resolveDir, args.path.slice(0, -4)), namespace: 'raw' }))
        build.onLoad({ filter: /.*/, namespace: 'raw' }, () => ({ contents: `export default ${JSON.stringify(styles)}`, loader: 'js' }))
      },
    }],
  })
  if (errors.length) throw new Error(`esbuild could not build ${entry}:\n${errors.map(error => error.text).join('\n')}`)
  const width = SCENARIO.viewport.width
  const height = SCENARIO.viewport.height
  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${width}, initial-scale=1">
<meta name="color-scheme" content="light">
<title>dsh-superagent · Source settings · visual capture</title>
<style>
${designTokens()}
html, body { margin: 0; width: ${width}px; height: ${height}px; background: var(--dsw-alias-bg-platform); color: var(--dsw-alias-label-primary); font-family: var(--ds-font-family); font-size: 14px; line-height: 22px; -webkit-font-smoothing: antialiased; }
#root { width: ${width}px; height: ${height}px; }
</style>
</head>
<body data-theme="light">
<div id="root"></div>
<script>${text}</script>
</body>
</html>
`
}

/** The fixture's entry module: the checkout's own when it carries one, else the copy this script ships beside itself. */
function entryOf(root) {
  const own = join(root, 'tests/fixtures/visual/entry.ts')
  const shipped = join(dirname(fileURLToPath(import.meta.url)), 'entry.ts')
  return existsSync(own) ? own : shipped
}

/** A checkout of this project: the panel sources and installed dependencies. */
export function assertCheckout(root) {
  for (const path of ['src/client/app.tsx', 'src/client/client.css', 'package.json', 'node_modules/esbuild', 'node_modules/react-dom']) {
    if (!existsSync(join(root, path))) throw new Error(`${root} is not a ready checkout of this project: ${path} is missing`)
  }
}
