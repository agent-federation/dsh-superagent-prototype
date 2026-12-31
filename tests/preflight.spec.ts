import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { assertEngines, dshRuntimeVersion, prototypeCommit, readEngines, runtimeVersions, satisfiesRange } from '../src/preflight.ts'

// Mock peer package resolution so the fallback path does not depend on the ambient installed DSH version.
const moduleResolution = vi.hoisted(() => ({
  resolve: (_specifier: string): string => { throw new Error('not installed') },
}))
vi.mock('node:module', async importOriginal => {
  const actual = await importOriginal<typeof import('node:module')>()
  return {
    ...actual,
    createRequire: (() => ({ resolve: (specifier: string) => moduleResolution.resolve(specifier) })) as unknown as
      typeof actual.createRequire,
  }
})

const NODE = '^24.22.3 || >=26.13.1'
const DSH = '^0.4.0-rc.2'
const engines = { dsh: DSH, node: NODE }
const temporary: string[] = []
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'preflight-')); temporary.push(dir); return dir }
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
  moduleResolution.resolve = () => { throw new Error('not installed') }
})

it.each([
  ['24.22.2', NODE, false], ['24.22.3', NODE, true], ['24.99.0', NODE, true], ['25.0.0', NODE, false],
  ['26.13.0', NODE, false], ['26.13.1', NODE, true], ['27.0.0', NODE, true], ['22.22.3', NODE, false],
  ['garbage', NODE, false], ['0.2.9', DSH, false], ['0.3.0-rc.5', DSH, false], ['0.3.1', DSH, false],
  // `^0.4.0-rc.2` is every 0.4 release at or after the candidate, and the release itself is one of them.
  ['0.4.0-rc.1', DSH, false], ['0.4.0-rc.2', DSH, true], ['0.4.0', DSH, true], ['0.4.1', DSH, true],
  // The check reads prereleases as candidates (`includePrerelease`): a deployment that follows the 0.4 line accepts 0.4.1-alpha.1
  // as readily as 0.4.0-rc.2, which is what "stay on latest 0.4" means here. Another minor does not.
  ['0.4.1-alpha.1', DSH, true], ['0.5.0', DSH, false],
])('reads %s as within %s: %s', (version, range, expected) => { expect(satisfiesRange(version, range)).toBe(expected) })

it('refuses an unsupported Node or DSH version with one message naming the required range and actual version', () => {
  expect(() => assertEngines({ dsh: '0.4.0-rc.2', node: '26.15.1', engines })).not.toThrow()
  expect(() => assertEngines({ dsh: '0.4.0-rc.2', node: '22.22.3', engines }))
    .toThrow('dsh-superagent requires Node ^24.22.3 || >=26.13.1; this process runs Node 22.22.3')
  expect(() => assertEngines({ dsh: '0.2.1', node: '26.15.1', engines }))
    .toThrow('dsh-superagent requires DSH ^0.4.0-rc.2; this process runs DSH 0.2.1')
  expect(() => assertEngines({ dsh: '0.2.1', node: '22.22.3', engines }))
    .toThrow('dsh-superagent requires Node ^24.22.3 || >=26.13.1 and DSH ^0.4.0-rc.2; this process runs Node 22.22.3 and DSH 0.2.1')
  // An unknown DSH version skips only the DSH comparison.
  expect(() => assertEngines({ dsh: undefined, node: '26.15.1', engines })).not.toThrow()
  expect(() => assertEngines({ dsh: undefined, node: '22.22.3', engines }))
    .toThrow('dsh-superagent requires Node ^24.22.3 || >=26.13.1; this process runs Node 22.22.3')
})

it('reads the package engine ranges and rejects a manifest without both', () => {
  expect(readEngines()).toEqual({ dsh: DSH, node: NODE })
  const manifest = join(temp(), 'package.json')
  writeFileSync(manifest, JSON.stringify({ engines: { node: NODE } }))
  expect(() => readEngines(manifest)).toThrow('must declare engines.dsh and engines.node ranges')
  writeFileSync(manifest, '{')
  expect(() => readEngines(manifest)).toThrow('cannot read its package.json engines')
})

it('reads the running DSH version from the profile anchor or a resolved DSH package, and reports when it is unknown', () => {
  const anchor = join(temp(), 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.8.7' }))
  const ctx = { get: (name: string) => name === 'profileContext' ? { installAnchor: anchor } : undefined }
  expect(dshRuntimeVersion(ctx)).toBe('9.8.7')
  expect(runtimeVersions(ctx, 13)).toEqual({
    dsh: '9.8.7', commit: expect.stringMatching(/^[0-9a-f]{7,}$|^unknown$/), schema: 13, node: process.versions.node,
  })
  // Fallback resolves the peer manifest through Node's module resolution, mocked here instead of the ambient package.
  const peer = join(temp(), 'package.json')
  writeFileSync(peer, JSON.stringify({ name: '@deepseek-ai/dsh-agent', version: '1.2.3' }))
  moduleResolution.resolve = specifier => {
    if (specifier === '@deepseek-ai/dsh-agent/package.json') return peer
    throw new Error('not installed')
  }
  expect(dshRuntimeVersion()).toBe('1.2.3')
  expect(runtimeVersions(undefined, 13).dsh).toBe('1.2.3')
  moduleResolution.resolve = () => { throw new Error('not installed') }
  expect(dshRuntimeVersion()).toBeUndefined()
  expect(runtimeVersions(undefined, 13).dsh).toBeNull()
})

it('reads the prototype commit from git metadata, covering detached HEAD, loose refs, packed-refs and linked worktrees', () => {
  expect(prototypeCommit(temp())).toBe('unknown')

  const detached = temp()
  mkdirSync(join(detached, '.git'))
  writeFileSync(join(detached, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n')
  expect(prototypeCommit(detached)).toBe('0123456')

  const loose = temp()
  mkdirSync(join(loose, '.git', 'refs', 'heads'), { recursive: true })
  writeFileSync(join(loose, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(loose, '.git', 'refs', 'heads', 'main'), 'abcdef0123456789abcdef0123456789abcdef01\n')
  expect(prototypeCommit(loose)).toBe('abcdef0')

  const packed = temp()
  mkdirSync(join(packed, '.git'))
  writeFileSync(join(packed, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(packed, '.git', 'packed-refs'),
    '# pack-refs with: peeled fully-peeled sorted\nfedcba9876543210fedcba9876543210fedcba98 refs/heads/main\n')
  expect(prototypeCommit(packed)).toBe('fedcba9')

  const shared = temp()
  mkdirSync(join(shared, '.git', 'worktrees', 'wt'), { recursive: true })
  mkdirSync(join(shared, '.git', 'refs', 'heads'), { recursive: true })
  writeFileSync(join(shared, '.git', 'refs', 'heads', 'main'), '1111111122222222333333334444444455555555\n')
  writeFileSync(join(shared, '.git', 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(shared, '.git', 'worktrees', 'wt', 'commondir'), '../..\n')
  const linked = temp()
  writeFileSync(join(linked, '.git'), `gitdir: ${join(shared, '.git', 'worktrees', 'wt')}\n`)
  expect(prototypeCommit(linked)).toBe('1111111')
})
