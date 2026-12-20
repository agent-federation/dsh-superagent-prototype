import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { assertEngines, dshRuntimeVersion, prototypeCommit, readEngines, runtimeVersions, satisfiesRange } from '../src/preflight.ts'

const NODE = '^24.22.3 || >=26.13.1'
const DSH = '^0.3.0-rc.4'
const engines = { dsh: DSH, node: NODE }
const temporary: string[] = []
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'preflight-')); temporary.push(dir); return dir }
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }) })

it.each([
  ['24.22.2', NODE, false], ['24.22.3', NODE, true], ['24.99.0', NODE, true], ['25.0.0', NODE, false],
  ['26.13.0', NODE, false], ['26.13.1', NODE, true], ['27.0.0', NODE, true], ['22.22.3', NODE, false],
  ['garbage', NODE, false], ['0.2.9', DSH, false], ['0.3.0-rc.3', DSH, false], ['0.3.0-rc.4', DSH, true],
  ['0.3.0-rc.5', DSH, true], ['0.3.0', DSH, true], ['0.3.1', DSH, true], ['0.4.0-rc.1', DSH, false], ['0.4.0', DSH, false],
])('reads %s as within %s: %s', (version, range, expected) => { expect(satisfiesRange(version, range)).toBe(expected) })

it('refuses an unsupported Node or DSH version with one message naming the required range and actual version', () => {
  expect(() => assertEngines({ dsh: '0.3.0-rc.4', node: '26.15.1', engines })).not.toThrow()
  expect(() => assertEngines({ dsh: '0.3.0-rc.4', node: '22.22.3', engines }))
    .toThrow('dsh-superagent requires Node ^24.22.3 || >=26.13.1; this process runs Node 22.22.3')
  expect(() => assertEngines({ dsh: '0.2.1', node: '26.15.1', engines }))
    .toThrow('dsh-superagent requires DSH ^0.3.0-rc.4; this process runs DSH 0.2.1')
  expect(() => assertEngines({ dsh: '0.2.1', node: '22.22.3', engines }))
    .toThrow('dsh-superagent requires Node ^24.22.3 || >=26.13.1 and DSH ^0.3.0-rc.4; this process runs Node 22.22.3 and DSH 0.2.1')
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

it('reads the running DSH version from the profile anchor or a resolved DSH package, and the prototype commit from git', () => {
  const manifest = join(temp(), 'package.json')
  writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.8.7' }))
  const ctx = { get: (name: string) => name === 'profileContext' ? { installAnchor: manifest } : undefined }
  expect(dshRuntimeVersion(ctx)).toBe('9.8.7')
  const fallback = dshRuntimeVersion()
  expect(fallback).toBeDefined()
  expect(satisfiesRange(fallback!, DSH)).toBe(true)
  expect(runtimeVersions(ctx, 13)).toEqual({
    dsh: '9.8.7', commit: expect.stringMatching(/^[0-9a-f]{7,}$|^unknown$/), schema: 13, node: process.versions.node,
  })
  expect(prototypeCommit()).toMatch(/^[0-9a-f]{7,}$/)
  expect(prototypeCommit(temp())).toBe('unknown')
  const checkout = temp()
  mkdirSync(join(checkout, '.git'))
  writeFileSync(join(checkout, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n')
  expect(prototypeCommit(checkout)).toBe('0123456')
  writeFileSync(join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(checkout, '.git', 'packed-refs'), '# pack-refs with: peeled fully-peeled sorted\nfedcba9876543210fedcba9876543210fedcba98 refs/heads/main\n')
  expect(prototypeCommit(checkout)).toBe('fedcba9')
})
