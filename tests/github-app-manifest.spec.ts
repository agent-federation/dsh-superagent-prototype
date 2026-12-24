import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const APP = join(ROOT, 'docs/runbooks/github-app')
const read = (name: string): string => readFileSync(join(APP, name), 'utf8')
const manifest = JSON.parse(read('manifest.json')) as {
  url: string
  hook_attributes: { url: string; active: boolean }
  redirect_url: string
  default_permissions: Record<string, string>
  default_events: string[]
  public: boolean
  request_oauth_on_install: boolean
}

describe('GitHub App manifest flow', () => {
  it('targets the fleet wake-only endpoint and the organization App', () => {
    expect(manifest.url).toBe('https://fleet.zae.life')
    expect(manifest.hook_attributes).toEqual({ url: 'https://fleet.zae.life/github/webhook', active: true })
    expect(manifest.public).toBe(false)
    expect(manifest.request_oauth_on_install).toBe(false)
    expect(read('index.html')).toContain('organizations/${encodeURIComponent(org)}/settings/apps/new')
    expect(read('index.html')).toContain('data-org="agent-federation"')
  })

  it('asks only for read-only permissions', () => {
    expect(manifest.default_permissions).toEqual({
      contents: 'read',
      issues: 'read',
      metadata: 'read',
      pull_requests: 'read',
    })
    for (const access of Object.values(manifest.default_permissions)) expect(access).toBe('read')
  })

  it('subscribes only to events the ingress admits', () => {
    expect(new Set(manifest.default_events)).toEqual(new Set([
      'issues',
      'issue_comment',
      'pull_request',
      'pull_request_review',
      'pull_request_review_comment',
    ]))
    const ingress = readFileSync(join(ROOT, 'src/sources/github-webhook.ts'), 'utf8')
    for (const event of manifest.default_events) expect(ingress).toContain(`'${event}'`)
  })

  it('ships both the flow server and the avatar', () => {
    expect(read('server.ts')).toContain('app-manifests/')
    expect(read('server.ts')).toContain('Bun.serve')
    expect(existsSync(join(APP, 'avatar.svg'))).toBe(true)
    expect(existsSync(join(APP, 'avatar.png'))).toBe(true)
  })
})
