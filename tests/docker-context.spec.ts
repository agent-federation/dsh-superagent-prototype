/**
 * The static half of the Worker-image smoke (issue #200): every `file:` dependency the lockfile resolves must be inside what
 * `scripts/broker/Dockerfile` COPYs, because the image's warm `pnpm install` sees only the copied context. The first fixture
 * release failed on exactly this — the tracked `.p0-package` tarball was left out of the context (#196/#197) — so the
 * negative cases here replay that regression, one COPY at a time, and the repository's own files are checked as they are.
 *
 * The context check is only half the guard: a COPY of a directory covers the paths in it, not the files themselves, so a
 * tarball the repository lost is still the smoke build's to catch. These tests keep that limit explicit rather than let the
 * static check read as a proof the image builds.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { checkDockerContext, normalizeDependencyPath, readCopyRules, readFileDependencies } from '../src/ci/docker-context.ts'
import { main as verifyMain } from '../scripts/verify-docker-context.ts'

const LOCKFILE = readFileSync('pnpm-lock.yaml', 'utf8')
const DOCKERFILE = readFileSync('scripts/broker/Dockerfile', 'utf8')
const TARBALL = '.p0-package/deepseek-ai-dsh-tool-subagent-0.3.0-rc.4.tgz'

/** The Dockerfile without the instruction that copies the tracked tarball: the regression #196/#197 shipped. */
const WITHOUT_TARBALL = DOCKERFILE.split('\n').filter(line => line !== 'COPY .p0-package /opt/pnpm-warm/.p0-package/').join('\n')

describe("the repository's lockfile is inside the Worker image's context", () => {
  it('reads every file: dependency the lockfile names, declared and resolved', () => {
    const dependencies = readFileDependencies(LOCKFILE)
    // One `specifier:` line in the root importer and one `tarball:` line in the package's resolution.
    expect(dependencies.map(dependency => dependency.kind)).toEqual(['specifier', 'tarball'])
    for (const dependency of dependencies) expect(dependency.path).toBe(TARBALL)
    // The lines move with the importer above them: this pull request adds three to the lockfile, none to either entry.
    expect(dependencies[0]?.line).toBe(133)
    expect(dependencies[1]?.line).toBe(881)
  })

  it('covers each of them with a COPY of the Dockerfile', () => {
    const checks = checkDockerContext(LOCKFILE, DOCKERFILE)
    expect(checks).toHaveLength(2)
    for (const check of checks) {
      expect(check.problem).toBeNull()
      expect(check.coveredBy?.sources).toContain('.p0-package')
    }
  })

  it('refuses the Dockerfile that omits the .p0-package COPY, naming the path and the lockfile line', () => {
    // The regression itself: the package files are still copied, the tarball is not.
    const dependencies = readFileDependencies(LOCKFILE)
    const checks = checkDockerContext(LOCKFILE, WITHOUT_TARBALL)
    expect(checks.map(check => check.problem === null)).toEqual([false, false])
    for (const check of checks) {
      expect(check.problem).toContain(TARBALL)
      expect(check.problem).toContain(`pnpm-lock.yaml:${check.dependency.line}`)
    }
    expect(checks.map(check => check.dependency.line)).toEqual(dependencies.map(dependency => dependency.line))
  })

  it('refuses a path outside .p0-package even when the directory itself is copied', () => {
    // The COPY set is the rule, not the directory: a dependency moved beside the package files is not copied by a COPY of
    // .p0-package, and the guard names it rather than trusting that a checkout has the file somewhere.
    const moved = LOCKFILE.split(TARBALL).join('.p0-packages/deepseek-ai-dsh-tool-subagent-0.3.0-rc.4.tgz')
    const checks = checkDockerContext(moved, DOCKERFILE)
    expect(checks).toHaveLength(2)
    for (const check of checks) expect(check.problem).toContain('.p0-packages/')
  })})

/** A lockfile naming one `file:` dependency, with the line the dependency sits on. */
function lockfileWith(path: string): string {
  return ['lockfileVersion: \'9.0\'', 'importers:', '  .:', '    devDependencies:', '      some-tool:', `        specifier: file:${path}`,
    '        version: file:' + path, '', 'packages:', '', `  some-tool@file:${path}:`, `    resolution: {tarball: file:${path}}`, ''].join('\n')
}

describe('the COPY set is read from the Dockerfile, not assumed', () => {
  it('reads sources, destination and line of every context COPY, and skips stage copies', () => {
    const text = [
      '# a comment naming COPY nothing /in/the/context',
      'FROM node:26.15.1-bookworm-slim AS base',
      'COPY package.json pnpm-lock.yaml pnpm-workspace.yaml /opt/pnpm-warm/',
      'COPY \\',
      '  --chown=node:node \\',
      '  .p0-package \\',
      '  /opt/pnpm-warm/.p0-package/',
      'COPY --from=base /opt/pnpm-warm /opt/pnpm-warm',
      'COPY lib/ /opt/dsh-broker/lib/',
    ].join('\n')
    expect(readCopyRules(text)).toEqual([
      { sources: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'], destination: '/opt/pnpm-warm/', line: 3 },
      { sources: ['.p0-package'], destination: '/opt/pnpm-warm/.p0-package/', line: 4 },
      { sources: ['lib'], destination: '/opt/dsh-broker/lib/', line: 9 },
    ])
  })

  it('fails closed: a COPY it cannot read is an error, not a skipped path', () => {
    expect(() => readCopyRules('FROM node:26.15.1-bookworm-slim\nCOPY\n')).toThrow(/COPY with no source or destination/)
    expect(() => readCopyRules('FROM scratch\nCOPY https://example.invalid/a.tgz /tmp/a.tgz\n')).toThrow(/COPY from a URL/)
  })

  it('accepts a path a directory source covers and refuses one it does not', () => {
    const covered = 'FROM node:26.15.1-bookworm-slim\nCOPY .p0-package/ /opt/pnpm-warm/.p0-package/\n'
    expect(checkDockerContext(lockfileWith('.p0-package/tool-1.0.0.tgz'), covered).every(check => check.problem === null)).toBe(true)
    // A file beside the tarball: the COPY of the directory still covers it, a COPY of the files alone does not.
    const filesOnly = 'FROM node:26.15.1-bookworm-slim\nCOPY package.json pnpm-lock.yaml /opt/pnpm-warm/\n'
    const checks = checkDockerContext(lockfileWith('.p0-package/tool-1.0.0.tgz'), filesOnly)
    expect(checks).toHaveLength(2)
    for (const check of checks) expect(check.problem).toContain('.p0-package/tool-1.0.0.tgz')
  })

  it('reads a ./ prefix and a trailing slash off a file: path, and keeps .. as written', () => {
    expect(normalizeDependencyPath('./.p0-package/tool-1.0.0.tgz')).toBe('.p0-package/tool-1.0.0.tgz')
    expect(normalizeDependencyPath('.p0-package/')).toBe('.p0-package')
    expect(normalizeDependencyPath('../outside/tool-1.0.0.tgz')).toBe('../outside/tool-1.0.0.tgz')
  })

  it('treats a sibling directory that only shares a prefix as not covered', () => {
    const text = 'FROM node:26.15.1-bookworm-slim\nCOPY .p0-package /opt/pnpm-warm/.p0-package/\n'
    expect(checkDockerContext(lockfileWith('.p0-package-extra/tool-1.0.0.tgz'), text).every(check => check.problem !== null)).toBe(true)
  })

  it('reads an escaping path as not covered', () => {
    const text = 'FROM node:26.15.1-bookworm-slim\nCOPY .p0-package /opt/pnpm-warm/.p0-package/\n'
    expect(checkDockerContext(lockfileWith('../elsewhere/tool-1.0.0.tgz'), text).every(check => check.problem !== null)).toBe(true)
  })
})

describe('the command names what it refuses', () => {
  it('exits 0 on the repository files and 2 on a Dockerfile with no COPY', () => {
    expect(verifyMain([])).toBe(0)
    expect(verifyMain(['--dockerfile', 'package.json'])).toBe(2)
  })

  it('exits 2 on a file that does not exist', () => {
    expect(verifyMain(['--lockfile', 'no-such-lockfile.yaml'])).toBe(2)
  })

  it('refuses a path outside the checkout rather than reading it', () => {
    // The guard reads files of the repository it runs in: a caller cannot point it at a lockfile or Dockerfile elsewhere.
    expect(verifyMain(['--lockfile', '../outside/pnpm-lock.yaml'])).toBe(2)
    expect(verifyMain(['--dockerfile', '/etc/passwd'])).toBe(2)
  })
})
