/**
 * The minimal browser driver a visual capture needs, written against the Chrome DevTools Protocol the way puppeteer and
 * playwright drive it, so a capture fetches neither a browser package nor a binary from the network. It needs Node's
 * global `WebSocket` client, which Node has since 22.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { webcrypto } from 'node:crypto'

// Node's WebSocket client reads a global `crypto` for its handshake mask; a jsdom test environment does not provide one.
// A crypto whose `subtle` is usable is left alone; one without it (or none at all) is replaced by Node's Web Crypto, so a
// page driver started in such an environment keeps working.
const subtleDigest = (globalThis as { crypto?: { subtle?: { digest?: unknown } } }).crypto?.subtle?.digest
if (typeof subtleDigest !== 'function') {
  Object.defineProperty(globalThis, 'crypto', { value: (webcrypto as unknown as Crypto), configurable: true, writable: true })
}

interface Message { id?: number; method?: string; params?: unknown; sessionId?: string; result?: unknown; error?: { message: string } }

/** One page of a headless Chrome: navigate, evaluate, keep the viewport fixed, screenshot. */
export class Page {
  private sequence = 0
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly handlers = new Map<string, ((params: unknown) => void)[]>()

  private readonly socket: WebSocket
  private readonly sessionId: string
  /** Everything the page logged and threw, so a capture that fails to render says why. */
  readonly console: string[] = []

  /** @param socket the browser-level DevTools socket, shared with the page's own session */
  constructor(socket: WebSocket, sessionId: string) {
    this.socket = socket
    this.sessionId = sessionId
    socket.addEventListener('message', (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as Message
      if (message.id !== undefined) {
        const waiting = this.pending.get(message.id)
        if (!waiting) return
        this.pending.delete(message.id)
        if (message.error) waiting.reject(new Error(message.error.message))
        else waiting.resolve(message.result)
        return
      }
      if (message.sessionId !== this.sessionId || !message.method) return
      for (const handler of this.handlers.get(message.method) ?? []) handler(message.params)
    })
    this.handlers.set('Runtime.exceptionThrown', [params => {
      const details = (params as { exceptionDetails?: { text?: string; exception?: { description?: string } } }).exceptionDetails
      this.console.push(`exception: ${details?.exception?.description ?? details?.text ?? 'unknown'}`)
    }])
    this.handlers.set('Runtime.consoleAPICalled', [params => {
      const { type, args } = params as { type?: string; args?: { value?: unknown; description?: string }[] }
      const text = (args ?? []).map(arg => arg.value ?? arg.description ?? '').join(' ')
      if (type === 'error' || type === 'warning') this.console.push(`console.${type}: ${text}`)
    }])
    this.handlers.set('Log.entryAdded', [params => {
      const entry = (params as { entry?: { level?: string; text?: string } }).entry
      this.console.push(`log.${entry?.level ?? 'info'}: ${entry?.text ?? ''}`)
    }])
    this.handlers.set('Page.javascriptDialogOpening', [params => {
      // No capture may hang on a page dialog: dismiss it and let the caller fail on what it waits for.
      const { type } = params as { type: string }
      void this.send('Page.handleJavaScriptDialog', { accept: type !== 'beforeunload' }).catch(() => {})
    }])
  }

  /** Enable the page domains a capture uses and pin the viewport, theme and locale-independent metrics. */
  async ready(): Promise<void> {
    for (const domain of ['Page', 'Runtime', 'Log']) await this.send(`${domain}.enable`)
    await this.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await this.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'reduce' }] })
  }

  private send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params, sessionId: this.sessionId }))
    })
  }

  /** Evaluate an expression in the page, awaiting promises, and return its JSON value; a page exception rejects. */
  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }) as
      { result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value as T
  }

  /** Navigate and wait for the page's `load` event. */
  async goto(url: string): Promise<void> {
    const loaded = new Promise<void>(resolve => this.handlers.set('Page.loadEventFired', [() => resolve()]))
    await this.send('Page.navigate', { url })
    await loaded
    this.handlers.delete('Page.loadEventFired')
  }

  /** Resolve once the expression evaluates truthy; reject with the URL's console errors after the timeout. */
  async waitFor<T>(description: string, expression: string, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const value = await this.evaluate<T | null>(`(() => { try { return (${expression}) } catch (error) { return null } })()`)
      if (value !== null && value !== false) return value
      if (Date.now() > deadline) {
        const logged = this.console.length ? `\n${this.console.join('\n')}` : ' (the page logged nothing)'
        throw new Error(`timed out after ${timeoutMs} ms waiting for ${description}${logged}`)
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }

  /** Two animation frames and a turn of the event loop, so fonts, layout and the first paint have happened. */
  async settle(): Promise<void> {
    await this.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    await this.evaluate('document.fonts ? document.fonts.ready.then(() => true) : true')
  }

  /** The viewport as a PNG. */
  async screenshot(): Promise<Buffer> {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }) as
      { data: string }
    return Buffer.from(data, 'base64')
  }

  close(): void { this.socket.close() }
}

/** What a launched capture point holds: the page, and a close that also ends Chrome. */
export interface CapturePoint { page: Page; close(): Promise<void> }

/**
 * Launch the given Chrome/Chromium headless with a private temporary profile, open one page, and return it.
 * @param executable a Chromium-family binary that accepts `--headless=new` and `--remote-debugging-port`
 */
export async function launch(executable: string, { verbose = false } = {}): Promise<CapturePoint> {
  const profile = await mkdtemp(join(tmpdir(), 'dsh-superagent-visual-'))
  // Ending a browser this launch started: a failed start must not leave a process behind.
  const stop = (child: ChildProcess): void => { child.removeAllListeners('exit'); child.kill('SIGKILL') }
  const start = async (sandbox: boolean): Promise<{ child: ChildProcess; socket: string }> => {
    const child = spawn(executable, ['--headless=new', '--remote-debugging-port=0', '--remote-allow-origins=*', '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-default-apps', '--disable-extensions', '--disable-breakpad', '--hide-scrollbars', '--force-color-profile=srgb',
      '--font-render-hinting=none', '--lang=zh-CN', '--window-size=1440,900', `--user-data-dir=${profile}`,
      ...sandbox ? [] : ['--no-sandbox'], 'about:blank'], { stdio: ['ignore', 'ignore', verbose ? 'inherit' : 'pipe'] })
    const socket = await new Promise<string>((resolve, reject) => {
      let seen = ''
      // A browser that never announces itself is killed here rather than left running behind a rejected launch.
      const timer = setTimeout(() => {
        stop(child)
        reject(new Error(`${executable} printed no DevTools address within 30 s`))
      }, 30_000)
      const read = (chunk: string) => {
        seen += chunk
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(seen)
        if (match) { clearTimeout(timer); resolve(match[1]!) }
      }
      child.stderr?.setEncoding('utf8').on('data', read)
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`${executable} exited with ${code} before it listened on DevTools`)) })
    })
    return { child, socket }
  }
  let launched: { child: ChildProcess; socket: string }
  try {
    launched = await start(false)
  } catch (error) {
    if (!/exited with/.test((error as Error).message)) throw error
    // A Chrome run as a non-root user of a hardened container refuses to start without its sandbox.
    launched = await start(true)
  }
  let page: Page | undefined
  const close = async () => {
    try { page?.close() } finally { stop(launched.child); await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  }
  try {
    page = await attachPage(launched.socket)
    await page.ready()
  } catch (error) {
    await close()
    throw error
  }
  return { page, close }
}

/** Create a fresh page target in its own browser context over the browser-level socket and attach a flat session to it. */
async function attachPage(websocket: string): Promise<Page> {
  const socket = new WebSocket(websocket)
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new Error('the browser DevTools socket did not open')), { once: true })
  })
  let sequence = 0
  const call = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const id = ++sequence
    return new Promise<T>((resolve, reject) => {
      const onMessage = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data)) as Message
        if (message.id !== id) return
        socket.removeEventListener('message', onMessage)
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result as T)
      }
      socket.addEventListener('message', onMessage)
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  const { browserContextId } = await call<{ browserContextId: string }>('Target.createBrowserContext')
  const { targetId } = await call<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId })
  const { sessionId } = await call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
  return new Page(socket, sessionId)
}
