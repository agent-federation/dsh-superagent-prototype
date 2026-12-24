/** The bundle's patch, read with the entry-list dialect DSH reads bundle patches with, and the agent presets it defines. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { REVIEWER_PRESET, ROUTER_PERMISSION_PRESET, ROUTER_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'
import { WORKER_SUBAGENT_PRESET } from '../src/sandbox/worker.ts'

interface Row { id?: string; name: string; disabled?: unknown; config?: Record<string, unknown> & { plugins?: Row[] } | Row[] }
/** The patch as DSH reads it: Cordis's include plugin parses `!!js` scalars, and applies the inserts to an entry list. */
async function patched(): Promise<Row[]> {
  const cordis = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json'))
  const include = cordis.resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema, applyEntryPatches } = await import(include) as {
    entryListSchema: unknown; applyEntryPatches(data: Row[], patches: unknown[], warn: (message: string) => void): Row[] }
  const yaml = await import(createRequire(include).resolve('js-yaml')) as { load(text: string, options: { schema: unknown }): unknown }
  const patches = yaml.load(readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as unknown[]
  const warnings: string[] = []
  // The base harness already has the stock `permission` row; the bundle patch restates it. Applying the patch to an empty
  // list would report a missing row and would not test the patch the deployment actually composes.
  const base = [{ id: 'permission', name: '@deepseek-ai/dsh-permission-presets',
    config: { presets: { 'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' } } } }]
  const rows = applyEntryPatches(base, patches, message => { warnings.push(message) })
  expect(warnings).toEqual([])
  return rows
}
/** Every plugin row of a preset, those inside groups too. */
const flat = (rows: readonly Row[]): Row[] => rows.flatMap(row => [row, ...Array.isArray(row.config) ? flat(row.config) : []])

/** A preset the patch defines, by its id. */
const presetOf = (rows: readonly Row[], id: string) => rows.map(row => row.config as { id?: string; order?: number; plugins: Row[] })
  .find(config => config?.id === id)!

it('defines the worker preset Executor Sessions run under, with the container-backed shell that moves long commands to the background', async () => {
  const rows = await patched()
  expect(rows.map(row => row.id)).toEqual(['permission', 'dsh-superagent', 'dsh-superagent-github', 'dsh-superagent-github-webhook', 'dsh-superagent-feishu', 'dsh-superagent-telegram',
    'dsh-superagent-worker-preset', 'dsh-superagent-worker-subagent-preset', 'dsh-superagent-reviewer-preset', 'dsh-superagent-router-preset'])
  expect(rows.find(row => row.id === 'dsh-superagent-telegram')).toMatchObject({ disabled: true, name: 'dsh-superagent/telegram-watch' })
  // The webhook ingress is its own disposable row, disabled by default; its settings' switch is the second, independent one.
  expect(rows.find(row => row.id === 'dsh-superagent-github-webhook')).toMatchObject({ disabled: true, name: 'dsh-superagent/github-webhook' })
  const permission = rows.find(row => row.id === 'permission')!.config as { presets: Record<string, { sandbox: string; approval: string }> }
  expect(permission.presets[ROUTER_PERMISSION_PRESET]).toEqual({ sandbox: 'danger-full-access', approval: 'ask' })
  expect(permission.presets['danger-full-access']).toEqual({ sandbox: 'danger-full-access', approval: 'never' })
  const preset = presetOf(rows, WORKER_PRESET)
  expect(preset.id).toBe(WORKER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  // U16-C: the Worker shell is our container-backed executor; the DSH bash sandbox is not mounted on Linux.
  expect(named('dsh-superagent/sandbox-shell')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-bash-sandbox')).toEqual([])
  expect(named('@deepseek-ai/dsh-pwsh-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-jobs')).toEqual([{ waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([expect.objectContaining({ fetch: false })])
  // Spawned subagents run under our dedicated limited subagent preset, not DSH's standard preset.
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([expect.objectContaining({ provider: 'spawn', agentPreset: WORKER_SUBAGENT_PRESET })])
  // What a worker needs, and none of what asks a person, presents, plans, changes the profile, schedules, sets goals or runs workflows.
  for (const name of ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner']) expect(named(name).length).toBeGreaterThan(0)
  // O3: an Executor Session gets no filesystem tools; U16-C G3: no host agent-instructions and no filesystem skill discovery.
  for (const name of ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-agent-instructions',
    '@deepseek-ai/dsh-skill-filesystem']) expect(named(name)).toEqual([])
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names).not.toContain(name)
})

it('defines the dedicated Worker subagent preset without host instruction or filesystem skill discovery', async () => {
  const rows = await patched()
  const preset = presetOf(rows, WORKER_SUBAGENT_PRESET)
  expect(preset.id).toBe(WORKER_SUBAGENT_PRESET)
  expect(preset.order).toBe(92)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  expect(named('dsh-superagent/sandbox-shell')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([expect.objectContaining({ provider: 'spawn', agentPreset: WORKER_SUBAGENT_PRESET })])
  for (const name of ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-tool-todo',
    '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-compaction-basic']) expect(named(name).length, name).toBeGreaterThan(0)
  for (const name of ['@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search']) expect(named(name), name).toEqual([])
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-tool-schedule',
    '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc',
    '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-office']) expect(names).not.toContain(name)
})

it('defines the router preset the main Session runs under: routing tools and runtime skills only, no shell, filesystem, jobs or instruction discovery', async () => {
  const rows = await patched()
  const router = presetOf(rows, ROUTER_PRESET), worker = presetOf(rows, WORKER_PRESET)
  expect(router.order).toBe(91)
  const plugins = flat(router.plugins)
  const named = (preset: Row[], name: string) => preset.filter(row => row.name === name).map(row => row.config)
  // B1-D2/D3/D7: no shell, no filesystem tools, no job controls, no filesystem skill discovery and no instruction injection.
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-skill-filesystem',
    '@deepseek-ai/dsh-agent-instructions', 'dsh-superagent/sandbox-shell']) expect(named(plugins, name), name).toEqual([])
  // B1-D3: the runtime skill loader stays; its skills come only from Sessions.bindSkills.
  for (const name of ['@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner']) expect(named(plugins, name).length, name).toBeGreaterThan(0)
  // The Worker preset keeps its sandboxed shell, job controls and runtime skill loader, but no host instructions or filesystem skills.
  for (const name of ['dsh-superagent/sandbox-shell', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-skill'])
    expect(named(flat(worker.plugins), name).length, `worker:${name}`).toBeGreaterThan(0)
  for (const name of ['@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-skill-filesystem'])
    expect(named(flat(worker.plugins), name), `worker:${name}`).toEqual([])
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names, name).not.toContain(name)
})

it('defines a reviewer preset with read/search tools and no write, shell, web, jobs, subagents or application tools', async () => {
  const rows = await patched()
  const reviewer = presetOf(rows, REVIEWER_PRESET)
  expect(reviewer.order).toBe(93)
  const plugins = flat(reviewer.plugins)
  const names = plugins.map(row => row.name)
  expect(names).toEqual(expect.arrayContaining(['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-time-context']))
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox', '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control',
    '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-ask-user',
    '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-tool-schedule',
    '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-tool-workflow']) expect(names, name).not.toContain(name)
})

it('labels every preset in English', async () => {
  const rows = await patched()
  const presets = rows.map(row => row.config as { name?: string; description?: string; id?: string } | undefined)
    .filter((config): config is { name?: string; description?: string; id?: string } => typeof config?.id === 'string')
  const cjk = /[\u3400-\u9fff]/
  for (const preset of presets) {
    expect(preset.name, `${preset.id} name`).not.toMatch(cjk)
    expect(preset.description, `${preset.id} description`).not.toMatch(cjk)
  }
})
