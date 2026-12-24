import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DIAGNOSTICS_HANDLER_DEPENDENCY_ALLOWLIST } from '../src/app/diagnostics/gate.ts'
import { QUERY_STEPS, SQL_STEPS } from '../src/app/diagnostics/sql-catalog.ts'
import { DIAGNOSTICS_FINDING_CODES, DIAGNOSTICS_QUERY_IDS, DIAGNOSTICS_QUERY_PARAMS } from '../src/app/diagnostics/types.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIAGNOSTICS = join(ROOT, 'src', 'app', 'diagnostics')
const HANDLER_CLOSURE = [
  'types.ts', 'params.ts', 'budget.ts', 'privacy.ts', 'sql-catalog.ts', 'executor.ts', 'queries.ts',
  'service.ts', 'gate.ts', 'handler.ts', 'verifier.ts',
] as const

function importsOf(file: string): { runtime: string[]; typeOnly: string[] } {
  const text = readFileSync(file, 'utf8')
  const runtime: string[] = []
  const typeOnly: string[] = []
  const pattern = /^\s*import\s+(type\s+)?[^;\n]*?from\s+['"]([^'"]+)['"]/gm
  for (const match of text.matchAll(pattern)) {
    const specifier = match[2]!
    if (match[1]) typeOnly.push(specifier)
    else runtime.push(specifier)
  }
  return { runtime, typeOnly }
}

describe('diagnostics dependency direction and closed query surface', () => {
  it('keeps the host handler closure free of Engine/Effects/Outbox/Sources/Sessions/Settings/Prompts/Commands/model, shell, network and arbitrary filesystem dependencies', () => {
    const allowedRuntime = new Set([
      'node:crypto', 'node:perf_hooks',
      // The #35 M2 credential form is the only thing the handler closure borrows from the management credential module: two
      // pure predicates over a presented string. Nothing there opens, stores, issues or rotates a credential.
      '../token.ts',
      ...HANDLER_CLOSURE.map(name => `./${name}`),
    ])
    const allowedTypeOnly = new Set(['node:http', ...HANDLER_CLOSURE.map(name => `./${name}`)])
    for (const name of HANDLER_CLOSURE) {
      expect(DIAGNOSTICS_HANDLER_DEPENDENCY_ALLOWLIST.has(name), name).toBe(true)
      const file = join(DIAGNOSTICS, name)
      const { runtime, typeOnly } = importsOf(file)
      for (const specifier of runtime) {
        expect(allowedRuntime.has(specifier), `${name} runtime import ${specifier}`).toBe(true)
        if (specifier !== '../token.ts') {
          expect(specifier).not.toMatch(/(^|\/)(engine|effects|outbox|sources|sessions|settings|prompts|commands|token|store|runtime|tools)(\.ts)?$/)
        }
        expect(specifier).not.toMatch(/^node:(fs|child_process|net|http|https|dgram|os|vm|worker_threads|cluster|dns|tls)$/)
      }
      for (const specifier of typeOnly) {
        expect(allowedTypeOnly.has(specifier), `${name} type import ${specifier}`).toBe(true)
        expect(specifier).not.toMatch(/(^|\/)(engine|effects|outbox|sources|sessions|settings|prompts|commands|token|store|runtime|tools)(\.ts)?$/)
      }
    }
    // Operator-only harness/cutover/mode helpers are never imported by the handler closure.
    const closureText = HANDLER_CLOSURE.map(name => readFileSync(join(DIAGNOSTICS, name), 'utf8')).join('\n')
    expect(closureText).not.toMatch(/from ['"]\.\/(mode-a|mode-b|cutover|harness)\.ts['"]/)
    expect(closureText).not.toMatch(/managementToken|ManagementToken|randomBytes/)
  })

  it('never registers a diagnostic Session or Worker tool', () => {
    for (const file of ['src/app/tools/main.ts', 'src/app/tools/executor.ts', 'src/app/sessions.ts']) {
      const text = readFileSync(join(ROOT, file), 'utf8')
      expect(text, file).not.toMatch(/name:\s*['"][^'"]*diagnostic/i)
      expect(text, file).not.toMatch(/orchestrator_diagnostics/)
    }
  })

  it('has exactly five closed query IDs, fixed parameters and fixed SQL steps with no mutation SQL', () => {
    expect([...DIAGNOSTICS_QUERY_IDS]).toEqual(['ticket_invariants', 'assignment_state', 'capability_denials', 'regrets', 'operational_queue'])
    expect(Object.keys(QUERY_STEPS).sort((left, right) => String(left).localeCompare(String(right)))).toEqual([...DIAGNOSTICS_QUERY_IDS].sort((left, right) => String(left).localeCompare(String(right))))
    expect(Object.keys(DIAGNOSTICS_FINDING_CODES).sort((left, right) => String(left).localeCompare(String(right)))).toEqual([...DIAGNOSTICS_QUERY_IDS].sort((left, right) => String(left).localeCompare(String(right))))
    expect(Object.keys(DIAGNOSTICS_QUERY_PARAMS).sort((left, right) => String(left).localeCompare(String(right)))).toEqual([...DIAGNOSTICS_QUERY_IDS].sort((left, right) => String(left).localeCompare(String(right))))
    for (const query of DIAGNOSTICS_QUERY_IDS) {
      expect(QUERY_STEPS[query]!.length).toBeGreaterThan(0)
      for (const id of QUERY_STEPS[query]!) {
        const step = SQL_STEPS[id]
        expect(step, id).toBeDefined()
        expect(step!.probe, id).not.toBe(true)
        expect(step!.sql, id).toMatch(/^\s*(SELECT|WITH)\b/i)
        expect(step!.sql, id).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|VACUUM|REPLACE)\b/i)
        for (const param of step!.params) expect(['text', 'int']).toContain(param.kind)
      }
    }
    // Probe steps are internal to execution verification and tests, never reachable through QUERY_STEPS.
    const queryStepIds = new Set(Object.values(QUERY_STEPS).flat())
    for (const [id, step] of Object.entries(SQL_STEPS)) {
      if (step.probe) expect(queryStepIds.has(id), id).toBe(false)
    }
    expect(readFileSync(join(DIAGNOSTICS, 'queries.ts'), 'utf8')).not.toMatch(/\$\{.*(since|until|queryId|param)/)
  })

  it('registers no diagnostic panel/client surface and leaves runtime input modules untouched', () => {
    const diagnosticFiles = readdirSync(DIAGNOSTICS).filter(name => name.endsWith('.ts'))
    expect(diagnosticFiles.sort((left, right) => String(left).localeCompare(String(right)))).toEqual([
      'budget.ts', 'cutover.ts', 'executor.ts', 'gate.ts', 'handler.ts', 'harness.ts', 'mode-a.ts', 'mode-b.ts',
      'params.ts', 'privacy.ts', 'queries.ts', 'service.ts', 'sql-catalog.ts', 'types.ts', 'verifier.ts',
    ])
    for (const file of diagnosticFiles) {
      const text = readFileSync(join(DIAGNOSTICS, file), 'utf8')
      expect(text, file).not.toMatch(/from ['"][^'"]*\/client\//)
    }
    expect(readFileSync(join(ROOT, 'src/app/runtime.ts'), 'utf8')).toContain('diagnostics: disabledDiagnosticsBinding()')
  })
})
