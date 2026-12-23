import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = join(ROOT, 'docs')
const INDEX = join(DOCS, 'README.md')
const FEATURES = join(DOCS, 'features')
const DOCS_PREFIX = DOCS + sep
const FEATURES_PREFIX = FEATURES + sep
const README_TABLE = '| Capability | Status | What it does | Read |'
const CATALOG_TABLE = '| Capability | Status | Page |'
const STATUSES = new Set([
  'Implemented',
  'Implemented (optional)',
  'Implemented (advisory)',
  'Implemented (S1, opt-in)',
  'Partially implemented',
  'Documented intent',
  'Planned',
])

function markdownFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return markdownFiles(path)
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : []
  })
}

function localLinks(file: string): string[] {
  return [...readFileSync(file, 'utf8').matchAll(/\]\(([^)\s]+)\)/g)]
    .map(match => match[1]!.split('#')[0]!)
    .filter(target => target && !/^[a-z][a-z0-9+.-]*:/i.test(target))
}

function tableRows(file: string, header: string): string[][] {
  const lines = readFileSync(file, 'utf8').split('\n')
  const headerCells = header.split('|').map(cell => cell.trim()).filter(Boolean)
  const start = lines.findIndex(line => {
    const cells = line.split('|').map(cell => cell.trim()).filter(Boolean)
    return cells.length === headerCells.length && cells.every((cell, index) => cell === headerCells[index])
  })
  if (start < 0) throw new Error(`table not found in ${relative(ROOT, file)}: ${header}`)
  const rows: string[][] = []
  for (const line of lines.slice(start + 1)) {
    if (!line.trim().startsWith('|')) break
    const cells = line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim())
    if (cells.every(cell => /^:?-+:?$/.test(cell))) continue
    rows.push(cells)
  }
  return rows
}

function capabilityStatuses(file: string, header: string): Map<string, string> {
  return new Map(tableRows(file, header).map((cells): [string, string] => [cells[0]!, cells[1]!]))
}

function invalidStatuses(statuses: string[]): string[] {
  return statuses.filter(status => !STATUSES.has(status))
}

function reachableDocuments(): Set<string> {
  const seen = new Set<string>([INDEX])
  const queue = [INDEX]
  while (queue.length > 0) {
    const file = queue.pop()!
    // Only the index and the capability pages are entry points. Other documents
    // are leaves: a page linked only from a runbook or experiment is not indexed.
    if (file !== INDEX && !file.startsWith(FEATURES_PREFIX)) continue
    for (const target of localLinks(file)) {
      const resolved = resolve(dirname(file), target)
      if (
        resolved.startsWith(DOCS_PREFIX) &&
        resolved.endsWith('.md') &&
        !seen.has(resolved) &&
        existsSync(resolved)
      ) {
        seen.add(resolved)
        queue.push(resolved)
      }
    }
  }
  return seen
}

describe('documentation entry points', () => {
  it('links every document from docs/README.md, directly or through a capability page', () => {
    const seen = reachableDocuments()
    const missing = markdownFiles(DOCS)
      .filter(file => file !== INDEX && !seen.has(file))
      .map(file => relative(ROOT, file))
    expect(missing).toEqual([])
  })

  it('resolves every local link in all documentation files', () => {
    const missing = [join(ROOT, 'README.md'), join(ROOT, 'SETUP.md'), ...markdownFiles(DOCS)].flatMap(file =>
      localLinks(file)
        .filter(target => !existsSync(resolve(dirname(file), target)))
        .map(target => `${relative(ROOT, file)} → ${target}`),
    )
    expect(missing).toEqual([])
  })

  it('keeps the README capability table and the feature catalog in sync', () => {
    const readme = capabilityStatuses(join(ROOT, 'README.md'), README_TABLE)
    const catalog = capabilityStatuses(join(FEATURES, 'README.md'), CATALOG_TABLE)
    expect([...catalog.keys()].sort()).toEqual([...readme.keys()].sort())
    for (const [capability, status] of readme) expect(catalog.get(capability)).toBe(status)
  })

  it('uses the closed status vocabulary in both tables', () => {
    const statuses = [
      ...capabilityStatuses(join(ROOT, 'README.md'), README_TABLE).values(),
      ...capabilityStatuses(join(FEATURES, 'README.md'), CATALOG_TABLE).values(),
    ]
    expect(invalidStatuses(statuses)).toEqual([])
  })

  it('rejects an undeclared status qualifier', () => {
    expect(invalidStatuses(['Implemented (bogus)'])).toEqual(['Implemented (bogus)'])
  })

  it('leaves no merge conflict markers in any document', () => {
    const files = markdownFiles(DOCS)
    const bad = files.filter(file => /^(<{7}|>{7}) /m.test(readFileSync(file, 'utf8')))
    expect(bad.map(file => relative(ROOT, file))).toEqual([])
  })
})
