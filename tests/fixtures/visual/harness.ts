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
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { launch, type CapturePoint } from './capture-browser.ts'
import { pngHeader } from './png.ts'
import { SCENARIO, type Scenario } from './scenario.ts'
import { designTokens } from './theme.ts'

// The scenario lives in its own module: the captured page imports it too, and this harness loads a browser at import time.
export { SCENARIO, type Scenario }

export interface CaptureRequest {
  /** The checkout of the commit to capture. */
  root: string
  /** The Chrome/Chromium binary to drive. */
  browser: string
  /** The PNG to write. */
  out: string
  /** The locale to render; the default is the English scenario. */
  locale?: 'zh' | 'en'
  /** Whether to also write what the page requested to `<out>.json`, as evidence. */
  log?: boolean
  verbose?: boolean
}
export interface CaptureResult { out: string; bytes: number; requests: string[] | undefined; entry: string }
interface PageState { ready: boolean; requests: string[] }

/** What a Node module reached only for its types becomes in the page: any named or default import resolves to a stub. */
const NODE_STUB = [
  'const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub, construct: () => stub })',
  'export default stub',
  'export const createHash = stub, createHmac = stub, randomBytes = stub, createCipheriv = stub, createDecipheriv = stub',
  'export const promisify = stub, readFile = stub, writeFile = stub, join = stub, resolve = stub, dirname = stub',
].join('\n')

/** The browser paths a capture tries, in order: an explicit setting, an installed Playwright build, then system names. */
export function browserCandidates(environment: NodeJS.ProcessEnv): string[] {
  const listen = (value: string | undefined) => (value || '').split(':').filter(Boolean)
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
function playwrightChromium(...roots: (string | undefined)[]): string[] {
  const found: string[] = []
  for (const root of roots) {
    if (!root) continue
    for (const base of [join(root, '.cache', 'ms-playwright'), join(root, 'Library', 'Caches', 'ms-playwright'),
      join(root, 'AppData', 'Local', 'ms-playwright')]) {
      if (!existsSync(base)) continue
      for (const name of readdirSync(base).filter(name => name.startsWith('chromium')).sort().reverse()) {
        // Both of Playwright's builds qualify: the full browser and the headless-only one.
        for (const binary of ['chrome-linux/chrome', 'chrome-linux64/chrome',
          'chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
          join('chrome-win', 'chrome.exe'), join('chrome-headless-shell-win', 'chrome-headless-shell.exe')]) {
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
export async function capture(request: CaptureRequest): Promise<CaptureResult> {
  const { root, browser, out, log = false, verbose = false, locale = SCENARIO.locale } = request
  const scenario = { ...SCENARIO, locale }
  assertCheckout(root)
  const entry = entryOf(root)
  const page = await buildPage(root, entry, jsxMode(root))
  const { server, url } = await serve(page)
  let point: CapturePoint | undefined
  try {
    point = await launch(browser, { verbose })
    await point.page.goto(`${url}?locale=${scenario.locale}&theme=${scenario.theme}`)
    // The fixture reports itself ready once its page has rendered — the Source card, the operator line opened, or the Eval list
    // — and that is what a capture waits for, not a fixed number of frames, which a loaded runner can outrun.
    await point.page.waitFor('the Source settings card',
      'window.__visualCapture ? window.__visualCapture.ready : null')
    await point.page.settle()
    const state = await point.page.evaluate<PageState>(
      '({ ready: window.__visualCapture.ready, requests: window.__visualCapture.probe.requests })')
    if (!state.ready) throw new Error('the panel fixture reported itself not ready')
    const writes = state.requests.filter((sent: string) => !sent.startsWith('GET '))
    if (writes.length) throw new Error(`the page tried to change state during a read-only capture: ${writes.join(', ')}`)
    const png = await point.page.screenshot()
    // The capture proves the scenario by its own bytes: the viewport's size and an opaque colour type.
    const header = pngHeader(png)
    if (header.width !== scenario.viewport.width || header.height !== scenario.viewport.height || header.bitDepth !== 8) {
      throw new Error(`the screenshot is ${header.width}×${header.height} at ${header.bitDepth} bits, not the scenario's viewport`)
    }
    mkdirSync(dirname(out), { recursive: true })
    await writeFile(out, png)
    if (log) {
      await writeFile(`${out}.json`, `${JSON.stringify({ ...scenario, root, entry: relative(root, entry), requests: state.requests }, null, 2)}\n`)
    }
    return { out, bytes: png.byteLength, requests: log ? state.requests : undefined, entry: relative(root, entry) }
  } finally {
    if (point) await point.close()
    await new Promise<void>(done => server.close(() => done()))
  }
}

/** Serve the page from a loopback origin for the length of one capture; the page itself loads nothing else. */
function serve(page: string): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    if (path === '/' || path === '/index.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page)
      return
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
  })
  return new Promise<{ server: Server; url: string }>((done, fail) => {
    // A port that cannot be bound fails the capture instead of leaving it waiting.
    server.on('error', fail)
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
export async function buildPage(root: string, entry: string, jsx = 'automatic'): Promise<string> {
  // NOSONAR: root is a git worktree created by the local capture command, not model-supplied input.
  const require = createRequire(join(root, 'package.json')) // NOSONAR
  const esbuild = require('esbuild')
  // The fixture page's own stand-ins for the host modules the panel reaches by value, which a page cannot run (see `entry.ts`).
  const stand = join(dirname(entry), 'entry.ts')
  // What a host module's import is replaced with: the fixture's data module, beside the stand-in for every relative import.
  // What the fixture's data module is: the host modules the panel reaches by value, and the rule an approved save is read by.
  const stub = [
    'export const APPROVED_ORIGIN = /^approval:/',
    'export const recordedApproval = (origin) => {',
    '  if (typeof origin !== "string" || !APPROVED_ORIGIN.test(origin)) return undefined',
    '  const text = origin.slice("approval:".length).trim()',
    '  return text === "" ? undefined : text.slice(0, 500)',
    '}',
    'export const hasApprovalReason = (origin) => recordedApproval(origin) !== undefined',
    'export const NO_COMMANDS = new Proxy({}, { get: () => () => Promise.resolve({ code: 0, stdout: "", stderr: "" }) })',
    'export const SETUP_FIELDS = { feishu: [], github: [] }',
    'export const DEFAULT_LAUNCH_ENV_PORT = 4123',
    'export const SCENARIO = { viewport: { width: 1440, height: 900 }, locale: "en", theme: "light" }',
  ].join('\n')
  const styles = readFileSync(join(root, 'src/client/client.css'), 'utf8') // NOSONAR: root is the operator-created capture worktree.
  // Plugins are only available to the asynchronous build, so the page is built once each capture starts.
  const result = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022', jsx,
    minify: false, legalComments: 'none', logLevel: 'silent', loader: { '.css': 'empty' },
    // React decides between its development and production builds by this flag; the page has no environment of its own.
    define: { [['process', 'env', 'NODE_ENV'].join('.')]: '"production"' },
    plugins: [{
      // The page runs no Node code: a module the panel imports for its types alone gets a stub, never a resolution.
      name: 'no-node-builtins',
      setup(plugin: { onResolve: (options: { filter: RegExp; namespace?: string }, callback: (resolution: { path: string;
          resolveDir?: string }) => { path: string; namespace: string } | undefined) => void
      onLoad: (options: { filter: RegExp; namespace: string }, callback: () => { contents: string; loader: 'js' }) => void }) {
        plugin.onResolve({ filter: /^node:/ }, resolution => ({ path: resolution.path, namespace: 'stub' }))
        // The stand-in's own re-export, from the plugin namespace it lives in, is the worktree's entry module.
        plugin.onResolve({ filter: /^entry\.ts$/ }, () => ({ path: entry, namespace: 'stand-in' }))
        // A host module the page imports for values rather than types resolves to the fixture's own stand-in, so a capture
        // never bundles host code — and a base checkout that reaches none of them is unaffected.
        plugin.onResolve({ filter: /(^|\/)(app\/mutation-guard|launch-environment|infra\/commands|deployment)(\.ts)?$/,
          namespace: 'file' }, () => ({ path: stand, namespace: 'stand-in' }))
        plugin.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: NODE_STUB, loader: 'js' }))
        // The stand-in module is the page's entry module, relative to every import esbuild resolves it for; its named exports
        // answer the host module each import asked for.
        plugin.onLoad({ filter: /.*/, namespace: 'stand-in' }, () => ({ contents: stub, loader: 'js' }))
      },
    }, {
      name: 'panel-stylesheet',
      setup(plugin: { onResolve: (options: { filter: RegExp }, callback: (resolution: { resolveDir: string; path: string }) =>
        { path: string; namespace: string }) => void
      onLoad: (options: { filter: RegExp; namespace: string }, callback: () => { contents: string; loader: 'js' }) => void }) {
        plugin.onResolve({ filter: /\?raw$/ }, resolution => ({ path: join(resolution.resolveDir, resolution.path.slice(0, -4)),
          namespace: 'raw' }))
        plugin.onLoad({ filter: /.*/, namespace: 'raw' }, () => ({ contents: `export default ${JSON.stringify(styles)}`, loader: 'js' }))
      },
    }],
  })
  if (result.errors.length) {
    throw new Error(`esbuild could not build ${entry}:\n${result.errors.map((error: { text: string }) => error.text).join('\n')}`)
  }
  const text = result.outputFiles.map((file: { text: string }) => file.text).join('\n')
  const width = SCENARIO.viewport.width
  const height = SCENARIO.viewport.height
  return `<!doctype html>
<html lang="en" data-theme="light">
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

/**
 * How to compile the panel's TSX. The automatic runtime needs `react/jsx-runtime`, which the checkout resolves; the classic
 * runtime needs React itself, which a checkout with an incomplete install may not resolve from its entry point.
 */
export function jsxMode(root: string): 'automatic' | 'transform' {
  try { createRequire(join(root, 'package.json')).resolve('react/jsx-runtime'); return 'automatic' } catch { return 'transform' }
}

/**
 * The fixture's entry module. A checkout from before this fixture existed (a pull request's base) gets the fixture this
 * command ships copied into that checkout, so its relative imports resolve against that base's panel components. The page
 * runs `main.ts`; `entry.ts` holds the data the panel's own module paths resolve to inside the page.
 */
function entryOf(root: string): string {
  const own = join(root, 'tests/fixtures/visual/main.ts')
  if (existsSync(join(root, 'tests/fixtures/visual/entry.ts')) && existsSync(own)) return own
  const shipped = dirname(fileURLToPath(import.meta.url))
  const staged = join(root, 'tests/fixtures/visual')
  cpSync(shipped, staged, { recursive: true })
  return join(staged, 'main.ts')
}

/** A checkout of this project: the panel sources and installed dependencies. */
export function assertCheckout(root: string): void {
  for (const path of ['src/client/app.tsx', 'src/client/client.css', 'package.json', 'node_modules/esbuild', 'node_modules/react-dom']) {
    if (!existsSync(join(root, path))) throw new Error(`${root} is not a ready checkout of this project: ${path} is missing`)
  }
}
