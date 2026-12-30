import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BundleRefusal, isGrantedPushRef, isValidBranchName, parseBundleHeader, validateBundleRefs } from '../src/sandbox/bundle.ts'
import { tempRoot } from './fixtures/tmp.ts'

const GIT_ENV = {
  ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}
const git = (cwd: string, args: string[]): string => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()

function packHeader(objectCount: number, version = 2): Buffer {
  const header = Buffer.alloc(12)
  header.write('PACK', 0, 'latin1')
  header.writeUInt32BE(version, 4)
  header.writeUInt32BE(objectCount, 8)
  return header
}

describe('bundle header parsing', () => {
  let directory: string
  let oidA: string
  let oidB: string
  beforeAll(() => {
    directory = tempRoot('sandbox-bundle-')
    git(directory, ['init', '-q', '-b', 'main', 'repo'])
    const repo = join(directory, 'repo')
    execFileSync('sh', ['-c', 'echo a > a'], { cwd: repo })
    git(repo, ['add', 'a'])
    git(repo, ['commit', '-qm', 'first'])
    oidA = git(repo, ['rev-parse', 'HEAD'])
    execFileSync('sh', ['-c', 'echo b > b'], { cwd: repo })
    git(repo, ['add', 'b'])
    git(repo, ['commit', '-qm', 'second'])
    oidB = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['bundle', 'create', join(directory, 'full.bundle'), 'refs/heads/main'])
    git(repo, ['bundle', 'create', join(directory, 'thin.bundle'), 'refs/heads/main', `^${oidA}`])
    git(repo, ['tag', '-a', 'v1', '-m', 'tag'])
    git(repo, ['bundle', 'create', join(directory, 'tag.bundle'), 'refs/tags/v1'])
  })
  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it('parses a real git bundle: taken refs, pack version and object count', () => {
    const header = parseBundleHeader(readFileSync(join(directory, 'full.bundle')))
    expect(header.version).toBe(2)
    expect(header.refs).toEqual([{ oid: oidB, ref: 'refs/heads/main' }])
    expect(header.prerequisites).toEqual([])
    expect(header.packVersion).toBe(2)
    expect(header.objectCount).toBeGreaterThan(0)
  })

  it('parses a thin bundle prerequisite and accepts it only for granted branch refs', () => {
    const header = parseBundleHeader(readFileSync(join(directory, 'thin.bundle')))
    expect(header.prerequisites).toEqual([oidA])
    expect(header.refs).toEqual([{ oid: oidB, ref: 'refs/heads/main' }])
    expect(validateBundleRefs(header, { branchPrefix: '', baseRef: 'base' })).toEqual([{ source: 'refs/heads/main', destination: 'refs/heads/main', branch: 'main' }])
    // The bundle's branch is the base branch and may not be pushed to.
    expect(() => validateBundleRefs(header, { branchPrefix: '', baseRef: 'main' })).toThrow(BundleRefusal)
  })

  it('refuses tag refs for push', () => {
    const header = parseBundleHeader(readFileSync(join(directory, 'tag.bundle')))
    expect(header.refs[0]!.ref).toBe('refs/tags/v1')
    expect(() => validateBundleRefs(header, { branchPrefix: 'agent/', baseRef: 'main' })).toThrow(BundleRefusal)
    try {
      validateBundleRefs(header, { branchPrefix: 'agent/', baseRef: 'main' })
    } catch (error) {
      expect((error as BundleRefusal).code).toBe('bundle_ref_not_granted')
    }
  })

  it('enforces the grant prefix and refuses pushes to the base branch', () => {
    expect(isGrantedPushRef('refs/heads/agent/fix-1', { branchPrefix: 'agent/', baseRef: 'main' })).toBe(true)
    expect(isGrantedPushRef('refs/heads/main', { branchPrefix: 'agent/', baseRef: 'main' })).toBe(false)
    expect(isGrantedPushRef('refs/heads/other/x', { branchPrefix: 'agent/', baseRef: 'main' })).toBe(false)
    expect(isGrantedPushRef('refs/heads/agent/', { branchPrefix: 'agent/', baseRef: 'main' })).toBe(false)
    expect(isGrantedPushRef('refs/tags/v1', { branchPrefix: 'agent/', baseRef: 'main' })).toBe(false)
    expect(isGrantedPushRef('refs/heads/main', { branchPrefix: '', baseRef: 'main' })).toBe(false)
    expect(isGrantedPushRef('refs/heads/topic', { branchPrefix: '', baseRef: 'main' })).toBe(true)
  })

  it('accepts valid branch names and refuses malformed ones', () => {
    expect(isValidBranchName('agent/fix-123')).toBe(true)
    expect(isValidBranchName('feat/x.y_z')).toBe(true)
    for (const bad of ['', '-x', 'a..b', 'a//b', 'a.lock', 'a b', 'a~1', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', '@{1}', '/a', 'a/']) {
      expect(isValidBranchName(bad), bad).toBe(false)
    }
  })

  it('refuses malformed headers, sizes, counts, prerequisites and duplicate refs', () => {
    const invalid = (bytes: Buffer) => {
      try {
        parseBundleHeader(bytes)
        return undefined
      } catch (error) {
        expect(error).toBeInstanceOf(BundleRefusal)
        return (error as BundleRefusal).code
      }
    }
    expect(invalid(Buffer.from('not a bundle\n\n'))).toBe('bundle_invalid')
    expect(invalid(Buffer.from('# v4 git bundle\n\n'))).toBe('bundle_invalid')
    expect(invalid(Buffer.from(`# v2 git bundle\n${oidA} refs/heads/main\n\n`))).toBe('bundle_invalid')
    expect(invalid(Buffer.concat([Buffer.from(`# v2 git bundle\n${oidA} refs/heads/main\n\n`), Buffer.from('PACK\x00\x00\x00\x02')]))).toBe('bundle_invalid')
    expect(invalid(Buffer.concat([Buffer.from(`# v2 git bundle\n${oidA} refs/heads/main\n\n`), Buffer.from('NOPE'), packHeader(1).subarray(4)]))).toBe('bundle_invalid')
    expect(invalid(Buffer.concat([Buffer.from(`# v2 git bundle\n${oidA} refs/heads/main\n\n`), packHeader(1, 4)]))).toBe('bundle_invalid')
    expect(invalid(Buffer.concat([Buffer.from(`# v2 git bundle\n${oidA} refs/heads/main\n\n`), packHeader(200_001)]))).toBe('bundle_too_many_objects')
    const manyRefs = Array.from({ length: 33 }, (_, index) => `${oidA} refs/heads/agent/b${index}`).join('\n')
    expect(invalid(Buffer.concat([Buffer.from(`# v2 git bundle\n${manyRefs}\n\n`), packHeader(1)]))).toBe('bundle_too_many_refs')
    const manyPrereqs = Array.from({ length: 1025 }, () => `-${oidA} base`).join('\n')
    expect(invalid(Buffer.concat([Buffer.from(`# v2 git bundle\n${manyPrereqs}\n${oidA} refs/heads/agent/x\n\n`), packHeader(1)]))).toBe('bundle_invalid')
    expect(invalid(Buffer.concat([Buffer.from(`# v2 git bundle\n${oidA} refs/heads/agent/x\n${oidA} refs/heads/agent/x\n\n`), packHeader(1)]))).toBe('bundle_invalid')
    expect(invalid(Buffer.concat([Buffer.from('# v2 git bundle\n'), Buffer.alloc(70 * 1024, 0x61), packHeader(1)]))).toBe('bundle_invalid')
    expect(invalid(Buffer.concat([Buffer.from(`# v2 git bundle\n-${'z'.repeat(40)} base\n${oidA} refs/heads/agent/x\n\n`), packHeader(1)]))).toBe('bundle_invalid')
    // A v3 header with the SHA-1 object-format capability is accepted.
    expect(parseBundleHeader(Buffer.concat([Buffer.from(`# v3 git bundle\n@object-format=sha1\n${oidA} refs/heads/agent/x\n\n`), packHeader(1)])))
      .toMatchObject({ version: 3, refs: [{ oid: oidA, ref: 'refs/heads/agent/x' }], objectCount: 1 })
  })

  it('refuses a bundle without refs', () => {
    const header = parseBundleHeader(Buffer.concat([Buffer.from('# v2 git bundle\n\n'), packHeader(1)]))
    expect(() => validateBundleRefs(header, { branchPrefix: 'agent/', baseRef: 'main' })).toThrow(/names no refs/)
  })
})
