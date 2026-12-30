/**
 * Live M2b backend tests (fer-poc#56).
 *
 * The subprocess is a Node one-liner, so these tests exercise request delivery, environment
 * sanitization, the trusted live configuration and the deadline without touching any provider.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { FerM2bLiveBackend, type FerM2bLiveBackendOptions } from '../../src/fer-poc/live-backend.ts'
import { tempRoot } from '../fixtures/tmp.ts'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

const dirs: string[] = []
const tempDir = (): string => {
  const dir = tempRoot('dsh-fer-live-')
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ECHO_SCRIPT = `let data=''; process.stdin.on('data', chunk => { data += chunk }); process.stdin.on('end', () => {
  console.log(JSON.stringify({
    env: {
      provider: process.env.FER_MVP_PROVIDER,
      live: process.env.FER_MVP_LIVE,
      slug: process.env.FER_MVP_SANDCOVERY_SLUG,
      template: process.env.FER_MVP_SANDCOVERY_TEMPLATE_ID,
      keyFile: process.env.FER_MVP_SANDCOVERY_KEY_FILE,
      spendCap: process.env.FER_MVP_SANDCOVERY_SPEND_CAP_MICRO_USD,
      lifecycle: process.env.FER_MVP_LIFECYCLE,
      leaked: process.env.DSH_PARENT_ONLY_MARKER ?? null,
    },
    stdin: Buffer.from(data).toString('base64'),
  }))
})`

function options(overrides: Partial<FerM2bLiveBackendOptions> = {}): FerM2bLiveBackendOptions {
  const dir = tempDir()
  const keyFile = join(dir, 'key')
  writeFileSync(keyFile, randomBytes(16).toString('hex'), { mode: 0o600 })
  return {
    ferRoot: dir,
    slug: 'e2b/2x4',
    templateId: 'tpl_test',
    keyFile,
    spendCapMicroUsd: 27_600,
    lifecyclePath: join(dir, 'lifecycle.json'),
    command: { bin: process.execPath, args: ['-e', ECHO_SCRIPT] },
    ...overrides,
  }
}

describe('FerM2bLiveBackend', () => {
  test('delivers the exact request bytes and builds the trusted live environment', async () => {
    process.env.DSH_PARENT_ONLY_MARKER = 'parent-only'
    try {
      const backend = new FerM2bLiveBackend(options())
      const requestBytes = utf8('{"mvpVersion":"fer.mvp/0"}\n')
      const observation = await backend.execute({ executionId: 'exec', taskId: 'task', requestBytes })
      expect(observation.exitCode).toBe(0)
      expect(observation.timedOut).toBe(false)
      const parsed = JSON.parse(new TextDecoder().decode(observation.responseBytes))
      expect(Buffer.from(parsed.stdin, 'base64').toString('utf8')).toBe(new TextDecoder().decode(requestBytes))
      expect(parsed.env).toMatchObject({
        provider: 'sandcovery',
        live: '1',
        slug: 'e2b/2x4',
        template: 'tpl_test',
        spendCap: '27600',
      })
      expect(parsed.env.keyFile).toMatch(/\/key$/)
      expect(parsed.env.leaked).toBe(null)
    } finally {
      delete process.env.DSH_PARENT_ONLY_MARKER
    }
  })

  test('passes the key as a path and never as a value', async () => {
    const opts = options()
    const backend = new FerM2bLiveBackend(opts)
    const observation = await backend.execute({
      executionId: 'exec', taskId: 'task', requestBytes: utf8('{}\n'),
    })
    const parsed = JSON.parse(new TextDecoder().decode(observation.responseBytes))
    expect(JSON.stringify(parsed.env)).not.toContain(readFileSync(opts.keyFile, 'utf8'))
  })

  test('accepts an image instead of a template and rejects both together', () => {
    expect(() => new FerM2bLiveBackend(options({ templateId: undefined, image: 'node:26' }))).not.toThrow()
    expect(() => new FerM2bLiveBackend(options({ image: 'node:26' }))).toThrow('not both')
  })

  test('fails closed when the key file is missing', () => {
    expect(() => new FerM2bLiveBackend(options({ keyFile: join(tempDir(), 'absent') }))).toThrow('key file')
  })

  test('marks a deadline expiry as timedOut and does not wait for the child', async () => {
    const backend = new FerM2bLiveBackend(options({
      command: { bin: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
    }))
    const observation = await backend.execute(
      { executionId: 'exec', taskId: 'task', requestBytes: utf8('{}\n') },
      { timeoutMs: 40 },
    )
    expect(observation.timedOut).toBe(true)
  })
})
