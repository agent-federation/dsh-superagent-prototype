// The CI visual capture of #175: its scenario, its fixture page, its one local command and its workflow are held to the
// boundary the issue sets. What needs a browser is a separate, opt-in test (`DSH_VISUAL_BROWSER`), because the Worker
// sandboxes this project runs in carry no browser: the job that drives one is CI.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { SCENARIO, browserCandidates, helpers } from './fixtures/visual/harness.ts'
import { pngHeader } from './fixtures/visual/png.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
const FIXTURE = join(ROOT, 'tests/fixtures/visual')
const fixture = readdirSync(FIXTURE)

it('pins the capture to the English scenario: light theme, 1440×900, default state', () => {
  expect(SCENARIO).toEqual({ viewport: { width: 1440, height: 900 }, locale: 'en', theme: 'light' })
  const page = read('tests/fixtures/visual/view.tsx')
  // The capture opens the English dictionary explicitly; the page still defaults to Chinese if no locale is asked for.
  expect(page).toContain("=== 'en' ? en : zh")
  // The page opens the Settings tab's Source group, not whatever the panel remembered.
  expect(page).toContain("sessionStorage.clear()")
  expect(page).toContain("settingsRoute('source')")
  // No interaction happens before the screenshot: the harness only navigates, waits and looks.
  const harness = read('tests/fixtures/visual/harness.ts')
  expect(harness).not.toMatch(/\bclick\(|keyboard|Input\.dispatch/)
})

it('starts the page without a DSH host, a management token or a production request', () => {
  const api = read('tests/fixtures/visual/api.ts')
  // The only token is the fixture's own capability; the panel still presents it as its read-only service credential.
  expect(api).toContain("export const CAPABILITY = 'visual-capture-service-credential'")
  expect(api).toContain('`Bearer management-token-${CAPABILITY}`')
  // Any request to another origin is refused rather than sent, and a write is refused as the read-only principal is.
  expect(api).toContain('if (url.origin !== location.origin) return json(')
  expect(api).toContain("if (method !== 'GET') return json(")
  const fixtureText = fixture.filter(name => /\.tsx?$/.test(name)).map(name => read(`tests/fixtures/visual/${name}`)).join('\n')
  // Nothing in the fixture reads a credential, an argument or a host: its data is written down.
  expect(fixtureText).not.toMatch(/process\.env|import\.meta\.env|process\.argv|fetch\(\s*['"\`]https?:/)
  // The captured page is built only from this repository's panel and the fixture page.
  const harness = read('tests/fixtures/visual/harness.ts')
  expect(harness).toContain("entryPoints: [entry]")
  // The fake API is answered in the page, not by a server the job would have to run.
  expect(read('tests/fixtures/visual/view.tsx')).toContain("import { install, probe, type Probe } from './api.ts'")
})

it('needs no DSH plugin and adds no browser package to the workspace', () => {
  for (const file of fixture.filter(name => /\.tsx?$/.test(name))) {
    const text = read(`tests/fixtures/visual/${file}`)
    const imports = [...text.matchAll(/^import .* from '([^']+)'/gm)].map(match => match[1]!)
    const external = imports.filter(specifier => !specifier.startsWith('.') && !specifier.startsWith('node:'))
    // The fixture reads React and DSH's client types, and drives its browser itself: no browser automation package.
    expect(external.filter(specifier => /playwright|puppeteer|selenium|webdriver/i.test(specifier))).toEqual([])
  }
  const manifest = JSON.parse(read('package.json')) as { dependencies: Record<string, string>
    devDependencies: Record<string, string> }
  expect(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
    .filter(name => /playwright|puppeteer/i.test(name))).toEqual([])
  // The browser is the runner's, found by these candidates in this order.
  expect(browserCandidates({ DSH_VISUAL_BROWSER: '/opt/chrome/chrome' })[0]).toBe('/opt/chrome/chrome')
  expect(helpers.bundler).toBe('esbuild')
  expect(helpers.nodeBuiltins).toContain('node:http')
})

it('builds the page from the checkout under capture, so a PR base and a PR head are captured the same way', () => {
  const harness = read('tests/fixtures/visual/harness.ts')
  // The stylesheet comes from the checkout's own `client.css`, the theme tokens from the fixture.
  expect(harness).toContain("readFileSync(join(root, 'src/client/client.css'), 'utf8')")
  expect(harness).toContain("createRequire(join(root, 'package.json'))")
  // A checkout without the fixture page gets the command's fixture copied in, so relative imports use that base's panel.
  expect(harness).toContain("const own = join(root, 'tests/fixtures/visual/main.ts')")
  expect(harness).toContain('cpSync(shipped, staged, { recursive: true })')
  // The host modules the head's panel reaches by value resolve to the fixture's data module inside the page, which runs no
  // host code; the page itself is `main.ts`, so the data module never mounts the panel.
  expect(harness).toContain("const stand = join(dirname(entry), 'entry.ts')")
  expect(harness).toContain("app\\/mutation-guard|launch-environment|infra\\/commands|deployment")
})

it('reproduces both captures with one documented local command', () => {
  const manifest = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
  expect(manifest.scripts['visual:capture']).toBe('node scripts/visual/capture.mjs')
  const cli = read('scripts/visual/capture.mjs')
  // The command takes both sides from any revision git reads, captures each from its own worktree, and reports identity.
  for (const flag of ['base', 'head', 'out', 'browser', 'log']) expect(cli).toContain(`--${flag}`)
  expect(cli).toContain("git(ROOT, ['worktree', 'add', '--detach'")
  expect(cli).toContain('byte-identical')
  // Each script is plain JavaScript with a header comment, so it runs on this repository's oldest supported Node.
  for (const script of ['capture.mjs', 'describe.mjs', 'capture-one.mjs']) {
    expect(read(`scripts/visual/${script}`)).toContain(' */\n')
  }
  const help = spawnSync(process.execPath, [join(ROOT, 'scripts/visual/capture.mjs'), '--help'], { encoding: 'utf8' })
  expect(help.status).toBe(0)
  expect(help.stdout).toContain('pnpm visual:capture [--base <revision>] [--head <revision>]')
  const described = spawnSync(process.execPath, [join(ROOT, 'scripts/visual/capture.mjs'), '--describe'], { encoding: 'utf8' })
  expect(described.status).toBe(0)
  expect(JSON.parse(described.stdout)).toMatchObject({ scenario: SCENARIO })
})

it('runs a workflow job that captures both sides, keeps both as artifacts and applies no pixel gate', () => {
  const workflow = read('.github/workflows/visual.yml')
  // Both side of a pull request, and the default branch.
  expect(workflow).toMatch(/^on:\n(\s+.*\n)*?\s+pull_request:/m)
  expect(workflow).toContain('branches: [main]')
  // The base comes from the event, or, on a push, from what the branch held before it — never from the head's own tree.
  expect(workflow).toContain('github.event.pull_request.base.sha')
  expect(workflow).toContain('github.event.before')
  expect(workflow).toContain('github.event.pull_request.head.sha')
  // One command captures both sides and the PNGs are uploaded.
  expect(workflow).toContain('visual:capture -- --base')
  expect(workflow).toContain('--allow-difference')
  expect(workflow).toContain('uses: actions/upload-artifact@')
  expect(workflow).toContain('path: artifacts/')
  // The comparison is linked from the pull request, and the job reads the repository only besides that comment.
  expect(workflow).toContain('issues.createComment')
  expect(workflow).toContain('issues.updateComment')
  expect(workflow).toContain('pull-requests: write')
  // No pixel gate: the job says so, and no image comparison runs in it.
  expect(workflow).toContain('no pixel or SSIM threshold')
  for (const banned of ['pixelmatch', 'odiff', 'diffImageToSnapshot', 'toMatchSnapshot']) expect(workflow).not.toContain(banned)
  // The browser is the CI runner's own, not a workspace dependency and not a Worker package.
  expect(workflow).toContain('Locate Chromium')
  expect(workflow).toContain('google-chrome')
  expect(workflow).not.toContain('npx --yes')
  expect(workflow).not.toContain('--allow-build')
  // A browser stays off every Worker: this workflow locates one on its runner and touches no sandbox image or broker.
  expect(workflow).not.toMatch(/BROKER_FS|sandbox-image|docker (run|build)/)
})

it('documents the job, the fixture and the command in a runbook the docs index links', () => {
  const runbook = read('docs/runbooks/visual-capture.md')
  for (const heading of ['## 1. What a capture is', '## 2. The local command', '## 3. The CI job', '## 4. What the job does and does not decide'])
    expect(runbook).toContain(heading)
  expect(runbook).toContain('pnpm visual:capture -- --base main --head HEAD')
  const index = read('docs/README.md')
  expect(index).toContain('[Visual capture](runbooks/visual-capture.md)')
  expect(index).toContain('runbooks/visual-capture.md')
})

it('reads a PNG header without a decoder, so a capture proves its own viewport', () => {
  const header = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
  header.writeUInt32BE(13, 8)
  header.write('IHDR', 12, 'latin1')
  header.writeUInt32BE(1440, 16)
  header.writeUInt32BE(900, 20)
  header.writeUInt8(8, 24)
  header.writeUInt8(6, 25)
  expect(pngHeader(header)).toEqual({ width: 1440, height: 900, bitDepth: 8, colorType: 6 })
  expect(() => pngHeader(Buffer.from('not a png at all, not at all, not at all'))).toThrow('not a PNG')
})

it('captures the page in a real browser when one is available', async () => {
  // A real capture is opt-in: the browser is CI's, and a Worker sandbox has none. Set DSH_VISUAL_BROWSER to run it.
  const browser = process.env.DSH_VISUAL_BROWSER
  if (!browser || !existsSync(join(ROOT, 'node_modules', 'esbuild'))) return
  const { capture } = await import('./fixtures/visual/harness.ts')
  const out = join(ROOT, '.artifacts', 'visual', 'spec.png')
  const result = await capture({ root: ROOT, browser, out })
  expect(result.bytes).toBeGreaterThan(0)
  expect(pngHeader(readFileSync(out))).toMatchObject({ width: 1440, height: 900 })
}, 120_000)

it('leaves the global environment as it found it, so the driver adds nothing in a test process', async () => {
  // The driver starts a real Chrome over a WebSocket; it must not patch globals to get there. A jsdom test environment
  // leaves a `crypto` without `subtle`, and loading the driver here keeps it exactly as it was.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true, writable: true })
  try {
    const driver = await import('./fixtures/visual/capture-browser.ts')
    expect(typeof driver.launch).toBe('function')
    expect(globalThis.crypto).toEqual({})
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor)
    else delete (globalThis as { crypto?: unknown }).crypto
  }
})
