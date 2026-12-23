import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RESOURCES } from '../src/app/resources.ts'
import { EXECUTOR_RESOURCES, MAX_SUBAGENT_DEPTH, capabilityDenial, capabilityRefusal, capabilityRoots, reviewerCapabilityDenial, type CapabilityRoots }
  from '../src/app/capabilities.ts'
import { CAPABILITY_DENIED_MAX_AGGREGATE_TOOLS, CAPABILITY_DENIED_MAX_TOOLS, CapabilityDenials, capabilityDeniedSummary, readCapabilityDenial,
  readCapabilityDeniedState } from '../src/app/capability-denials.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'

const TICKET = 'ticket-1'

describe('Worker capability checks', () => {
  let root: string
  let ticket: string
  let sibling: string
  let stateDir: string
  let home: string
  let dshHome: string
  let roots: CapabilityRoots
  const check = (extra: { depth?: number } = {}) => ({ ticketId: TICKET, roots, ...extra })

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'capabilities-')))
    ticket = join(root, 'work', 'ticket-a')
    sibling = join(root, 'work', 'ticket-ab')
    stateDir = join(root, 'state')
    home = join(root, 'home')
    dshHome = join(home, '.dsh')
    for (const directory of [ticket, sibling, stateDir, home, dshHome]) mkdirSync(directory, { recursive: true })
    writeFileSync(join(ticket, 'a.txt'), 'ticket file')
    writeFileSync(join(sibling, 'secret.txt'), 'another ticket')
    writeFileSync(join(stateDir, 'management-token'), 'token')
    writeFileSync(join(dshHome, '.credentials.yaml'), 'secret')
    writeFileSync(join(home, 'id_rsa'), 'secret')
    roots = { ticket }
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('lets the Worker read and write inside its own Ticket', () => {
    expect(capabilityRefusal('read', { file_path: join(ticket, 'a.txt') }, check())).toBeUndefined()
    expect(capabilityRefusal('write', { file_path: join(ticket, 'new.txt'), content: 'x' }, check())).toBeUndefined()
    expect(capabilityRefusal('edit', { file_path: 'a.txt', old_string: 'a', new_string: 'b' }, check())).toBeUndefined()
    expect(capabilityRefusal('read_image', { file_path: join(ticket, 'image.png') }, check())).toBeUndefined()
  })

  it('refuses the state directory, the credential store, home and proc', () => {
    for (const path of [join(stateDir, 'management-token'), join(dshHome, '.credentials.yaml'), join(home, 'id_rsa'), '/proc/self/environ'])
      expect(capabilityRefusal('read', { file_path: path }, check())).toMatch(/outside this Ticket/)
  })

  it('refuses traversal and a sibling Ticket with a shared prefix', () => {
    expect(capabilityRefusal('read', { file_path: join(ticket, '..', 'ticket-ab', 'secret.txt') }, check())).toMatch(/outside this Ticket/)
    expect(capabilityRefusal('read', { file_path: join(sibling, 'secret.txt') }, check())).toMatch(/outside this Ticket/)
  })

  it('follows symlinks before deciding, including dangling ones', () => {
    symlinkSync(home, join(ticket, 'escape'))
    expect(capabilityRefusal('read', { file_path: join(ticket, 'escape', 'id_rsa') }, check())).toMatch(/outside this Ticket/)
    symlinkSync(join(home, 'later'), join(ticket, 'dangling'))
    expect(capabilityRefusal('read', { file_path: join(ticket, 'dangling', 'x') }, check())).toMatch(/outside this Ticket/)
    symlinkSync(join(ticket, 'a.txt'), join(ticket, 'inside'))
    expect(capabilityRefusal('read', { file_path: join(ticket, 'inside') }, check())).toBeUndefined()
  })

  it('refuses path forms that would leave the root', () => {
    expect(capabilityRefusal('read', { file_path: '' }, check())).toMatch(/needs a valid path/)
    expect(capabilityRefusal('read', { file_path: 'a\0b' }, check())).toMatch(/needs a valid path/)
    expect(capabilityRefusal('read', {}, check())).toMatch(/needs a valid path/)
    // The filesystem backend expands a leading tilde; the guard must not treat it as Ticket-relative.
    expect(capabilityRefusal('read', { file_path: '~/.dsh/.credentials.yaml' }, check())).toMatch(/needs a valid path/)
    expect(capabilityRefusal('read', { file_path: '~' }, check())).toMatch(/needs a valid path/)
    // An unresolvable path (symlink loop) fails closed rather than falling back to its spelling.
    symlinkSync('loop', join(ticket, 'loop'))
    expect(capabilityRefusal('read', { file_path: join(ticket, 'loop', 'x') }, check())).toMatch(/needs a valid path/)
  })

  it('checks the search base and refuses escaping glob patterns', () => {
    expect(capabilityRefusal('glob', { pattern: '**/*.ts' }, check())).toBeUndefined()
    // Literal leading segments are resolved too: a symlinked first segment may not escape.
    symlinkSync(home, join(ticket, 'link'))
    expect(capabilityRefusal('glob', { pattern: 'link/**' }, check())).toMatch(/may not leave this Ticket/)
    mkdirSync(join(ticket, 'sub'))
    expect(capabilityRefusal('glob', { pattern: 'sub/**' }, check())).toBeUndefined()
    expect(capabilityRefusal('glob', { pattern: '*.ts', path: ticket }, check())).toBeUndefined()
    expect(capabilityRefusal('glob', { pattern: '/etc/*' }, check())).toMatch(/may not leave this Ticket/)
    expect(capabilityRefusal('glob', { pattern: '../**' }, check())).toMatch(/may not leave this Ticket/)
    expect(capabilityRefusal('glob', { pattern: '*.ts', path: stateDir }, check())).toMatch(/outside this Ticket/)
    expect(capabilityRefusal('grep', { pattern: 'x', path: stateDir }, check())).toMatch(/outside this Ticket/)
    // A search root that is a symlink out of the Ticket is refused before the backend sees it.
    symlinkSync(home, join(ticket, 'search-escape'))
    expect(capabilityRefusal('glob', { pattern: '**/*', path: join(ticket, 'search-escape') }, check())).toMatch(/outside this Ticket/)
    expect(capabilityRefusal('grep', { pattern: 'x', path: join(ticket, 'search-escape') }, check())).toMatch(/outside this Ticket/)
    expect(capabilityRefusal('grep', { pattern: 'x' }, check())).toBeUndefined()
  })

  it('reads only its own Ticket and executor resources', () => {
    expect(capabilityRefusal('orchestrator_read', { resource: `ticket/${TICKET}` }, check())).toBeUndefined()
    expect(capabilityRefusal('orchestrator_read', { resource: `ticket/${TICKET}/inputs` }, check())).toBeUndefined()
    expect(capabilityRefusal('orchestrator_read', { resource: 'trigger/abc' }, check())).toBeUndefined()
    expect(capabilityRefusal('orchestrator_read', { resource: 'ticket/ticket-2' }, check())).toMatch(/another Ticket/)
    expect(capabilityRefusal('orchestrator_read', { resource: 'settings' }, check())).toMatch(/may not read/)
    expect(capabilityRefusal('orchestrator_read', { resource: `ticket/${TICKET}/../../settings` }, check())).toMatch(/traversal segments/)
    expect(capabilityRefusal('orchestrator_read', {}, check())).toMatch(/needs a resource/)
  })

  it('refuses inter-agent tools, web fetch and unknown tools', () => {
    for (const tool of ['send_message', 'list_agents', 'interrupt_agent', 'web_search', 'web_fetch', 'mystery'])
      expect(capabilityRefusal(tool, {}, check())).toMatch(/Capability denied/)
  })

  it('allows the Worker\'s own Ticket-scoped tools', () => {
    for (const tool of ['orchestrator_ack', 'orchestrator_report', 'orchestrator_thread_unrelated',
      'orchestrator_thread_follow', 'orchestrator_trigger_handback', 'orchestrator_review_resolve'])
      expect(capabilityRefusal(tool, {}, check())).toBeUndefined()
  })

  it('caps subagent depth', () => {
    expect(capabilityRefusal('subagent', {}, check({ depth: MAX_SUBAGENT_DEPTH - 1 }))).toBeUndefined()
    expect(capabilityRefusal('subagent', {}, check({ depth: MAX_SUBAGENT_DEPTH }))).toMatch(/depth limit/)
  })

  it('does not path-check bash in this revision, and refuses file tools without a Ticket root', () => {
    expect(capabilityRefusal('bash', { command: 'cat /etc/passwd' }, check())).toBeUndefined()
    expect(capabilityRefusal('read', { file_path: '/etc/passwd' }, { ticketId: TICKET })).toMatch(/needs an established Ticket directory/)
  })

  it('derives roots from the Ticket directory and fails closed without one', () => {
    expect(capabilityRoots({ execution: { name: 'n', directory: ticket, assignment: '' } })).toEqual({ ticket })
    expect(capabilityRoots({})).toBeUndefined()
  })

  it('keeps the executor resource prefixes in sync with the resource table', () => {
    const declared = new Set(RESOURCES.filter(resource => resource.executor).map(resource => `${resource.name.split('/')[0]}/`))
    expect(new Set(EXECUTOR_RESOURCES)).toEqual(declared)
  })
})

describe('reviewer capability checks', () => {
  let root: string
  let workspace: string
  let outside: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'reviewer-capabilities-')))
    workspace = join(root, 'repo')
    outside = join(root, 'state')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(workspace, 'a.txt'), 'review me')
    writeFileSync(join(outside, 'management-token'), 'secret')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('allows reads and searches inside the reviewer workspace', () => {
    expect(reviewerCapabilityDenial('read', { file_path: join(workspace, 'a.txt') }, workspace)).toBeUndefined()
    expect(reviewerCapabilityDenial('glob', { pattern: '**/*.ts' }, workspace)).toBeUndefined()
    expect(reviewerCapabilityDenial('grep', { pattern: 'review', path: workspace }, workspace)).toBeUndefined()
    expect(reviewerCapabilityDenial('todo_write', { todos: [] }, workspace)).toBeUndefined()
  })

  it('refuses writes, shell, web, subagents and application tools by name', () => {
    for (const tool of ['write', 'edit', 'bash', 'job_output', 'web_search', 'subagent', 'orchestrator_report', 'present'])
      expect(reviewerCapabilityDenial(tool, {}, workspace)?.reason, tool).toBe('toolDenied')
  })

  it('refuses absolute and traversing reads outside the workspace', () => {
    expect(reviewerCapabilityDenial('read', { file_path: join(outside, 'management-token') }, workspace)?.reason).toBe('outsideTicket')
    expect(reviewerCapabilityDenial('read', { file_path: join(workspace, '..', 'state', 'management-token') }, workspace)?.reason)
      .toBe('outsideTicket')
    expect(reviewerCapabilityDenial('glob', { pattern: '../state/**' }, workspace)?.reason).toBe('outsideTicket')
    expect(reviewerCapabilityDenial('read', { file_path: '~/.dsh/.credentials.yaml' }, workspace)?.reason).toBe('invalidPath')
  })
})

describe('Worker capability denial observation', () => {
  let root: string
  let ticket: string
  let roots: CapabilityRoots
  let store: Store
  const check = (extra: { depth?: number } = {}) => ({ ticketId: TICKET, roots, ...extra })
  const aggregateSum = (aggregate: { tools: { count: number }[]; other?: number }) =>
    aggregate.tools.reduce((sum, tool) => sum + tool.count, 0) + (aggregate.other ?? 0)

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'capability-denials-')))
    ticket = join(root, 'ticket-a')
    mkdirSync(ticket, { recursive: true })
    roots = { ticket }
    store = new Store(join(root, 'state.sqlite'))
  })
  afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }) })

  it('classifies each refusal without keeping the denied path or resource in the reason', () => {
    const secret = join(root, 'secret.txt')
    expect(capabilityDenial('read', { file_path: secret }, check())).toEqual({ message: expect.stringContaining(secret), reason: 'outsideTicket' })
    expect(capabilityDenial('read', { file_path: '' }, check())?.reason).toBe('invalidPath')
    expect(capabilityDenial('read', { file_path: 'a.txt' }, { ticketId: TICKET })?.reason).toBe('noTicketDirectory')
    expect(capabilityDenial('glob', { pattern: '/etc/*' }, check())?.reason).toBe('outsideTicket')
    expect(capabilityDenial('glob', { pattern: '' }, check())?.reason).toBe('invalidPattern')
    expect(capabilityDenial('send_message', {}, check())?.reason).toBe('toolDenied')
    expect(capabilityDenial('mystery', {}, check())?.reason).toBe('toolNotAllowed')
    expect(capabilityDenial('orchestrator_read', {}, check())?.reason).toBe('invalidResource')
    expect(capabilityDenial('orchestrator_read', { resource: 'ticket/other' }, check())?.reason).toBe('resourceDenied')
    expect(capabilityDenial('subagent', {}, check({ depth: MAX_SUBAGENT_DEPTH }))?.reason).toBe('depthLimit')
    // The classes are fixed values and never include the model-supplied argument.
    expect(capabilityDenial('read', { file_path: secret }, check())?.reason).not.toContain('secret')
  })

  it('counts denials per Ticket and tool name with reason classes, never arguments or paths', () => {
    const denials = new CapabilityDenials(store)
    const secret = '/home/operator/.dsh/.credentials.yaml'
    const first = '2026-09-10T00:00:01.000Z', second = '2026-09-10T00:00:02.000Z', third = '2026-09-10T00:00:03.000Z'
    denials.record('t1', 'read', capabilityDenial('read', { file_path: secret }, check())!.reason, first)
    denials.record('t1', 'read', 'outsideTicket', second)
    denials.record('t1', 'web_search', 'toolNotAllowed', third)
    denials.record('t2', 'send_message', 'toolDenied', third)
    expect(readCapabilityDenial(store, 't1')).toEqual({
      ticketId: 't1', total: 3, updatedAt: third,
      tools: [{ tool: 'read', count: 2, reasons: { outsideTicket: 2 }, lastAt: second },
        { tool: 'web_search', count: 1, reasons: { toolNotAllowed: 1 }, lastAt: third }],
    })
    expect(readCapabilityDenial(store, 't2')).toMatchObject({ ticketId: 't2', total: 1,
      tools: [{ tool: 'send_message', count: 1, reasons: { toolDenied: 1 } }] })
    expect(readCapabilityDenial(store, 'missing')).toBeUndefined()
    expect(capabilityDeniedSummary(store)).toEqual({
      total: 4,
      tools: [{ tool: 'read', count: 2 }, { tool: 'send_message', count: 1 }, { tool: 'web_search', count: 1 }],
      tickets: [expect.objectContaining({ ticketId: 't1', total: 3 }), expect.objectContaining({ ticketId: 't2', total: 1 })],
    })
    // The stored record holds only the tool name and fixed class, not the denied path.
    const stored = JSON.stringify(store.get(KV.capability.denied('t1')))
    expect(stored).not.toContain(secret)
    expect(stored).not.toContain('credentials')
    expect(stored).not.toContain('outside this Ticket')
  })

  it('serves the compact state aggregate from one key without scanning historical Ticket counters', () => {
    const denials = new CapabilityDenials(store)
    denials.record('t1', 'read', 'outsideTicket', '2026-09-10T00:00:01.000Z')
    denials.record('t1', 'read', 'outsideTicket', '2026-09-10T00:00:02.000Z')
    denials.record('t2', 'web_search', 'toolNotAllowed', '2026-09-10T00:00:03.000Z')
    const keys = vi.spyOn(store, 'keys')
    const get = vi.spyOn(store, 'get')
    expect(readCapabilityDeniedState(store)).toEqual({ total: 3,
      tools: [{ tool: 'read', count: 2 }, { tool: 'web_search', count: 1 }] })
    expect(keys).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith(KV.capability.deniedAggregate)
    // The aggregate export still carries every Ticket's complete detail.
    expect(capabilityDeniedSummary(store)).toEqual({ total: 3,
      tools: [{ tool: 'read', count: 2 }, { tool: 'web_search', count: 1 }],
      tickets: expect.arrayContaining([expect.objectContaining({ ticketId: 't1', total: 2 }),
        expect.objectContaining({ ticketId: 't2', total: 1 })]) })
    expect(keys).toHaveBeenCalled()
    // An aggregate record absent on a fresh database reads as empty.
    store.delete(KV.capability.deniedAggregate)
    expect(readCapabilityDeniedState(store)).toEqual({ total: 0, tools: [] })
  })

  it('records Ticket-overflow tool names in the global aggregate before the aggregate limit', () => {
    const denials = new CapabilityDenials(store)
    const at = '2026-09-10T00:00:01.000Z'
    for (let index = 0; index < CAPABILITY_DENIED_MAX_TOOLS + 8; index++) denials.record('t1', `tool-${index}`, 'toolNotAllowed', at)
    const ticket = store.get(KV.capability.denied('t1'))!
    const aggregate = store.get(KV.capability.deniedAggregate)!
    expect(ticket.tools).toHaveLength(CAPABILITY_DENIED_MAX_TOOLS)
    expect(ticket.overflow).toMatchObject({ count: 8 })
    expect(aggregate.total).toBe(CAPABILITY_DENIED_MAX_TOOLS + 8)
    expect(aggregate.tools).toHaveLength(CAPABILITY_DENIED_MAX_TOOLS + 8)
    expect(aggregate.other).toBeUndefined()
    expect(aggregate.tools.find(tool => tool.tool === `tool-${CAPABILITY_DENIED_MAX_TOOLS}`)).toEqual({ tool: `tool-${CAPABILITY_DENIED_MAX_TOOLS}`, count: 1 })
    expect(aggregate.total).toBe(aggregateSum(aggregate))
  })

  it('keeps repeated and distinct denials within a fixed-size per-Ticket record', () => {
    const denials = new CapabilityDenials(store)
    const at = '2026-09-10T00:00:01.000Z'
    for (let index = 0; index < 50; index++) denials.record('t1', 'read', 'outsideTicket', at)
    const repeated = store.get(KV.capability.denied('t1'))!
    expect(repeated.total).toBe(50)
    expect(repeated.tools).toEqual([{ tool: 'read', count: 50, reasons: { outsideTicket: 50 }, lastAt: at }])
    const repeatedSize = JSON.stringify(repeated).length
    for (let index = 0; index < 50; index++) denials.record('t1', 'read', 'outsideTicket', at)
    expect(JSON.stringify(store.get(KV.capability.denied('t1'))).length).toBeLessThan(repeatedSize + 16)
    // Distinct names past the per-Ticket bound fold into `overflow` instead of growing storage.
    for (let index = 0; index < 200; index++) denials.record('t1', `tool-${index}`, index % 2 ? 'toolNotAllowed' : 'outsideTicket', at)
    const bounded = store.get(KV.capability.denied('t1'))!
    expect(bounded.total).toBe(300)
    expect(bounded.tools).toHaveLength(CAPABILITY_DENIED_MAX_TOOLS)
    expect(bounded.overflow).toEqual({ count: 169, reasons: { toolNotAllowed: 85, outsideTicket: 84 }, lastAt: at })
    expect(JSON.stringify(bounded).length).toBeLessThan(16_384)
    for (let index = 0; index < 100; index++) denials.record('t1', `extra-${index}`, 'toolNotAllowed', at)
    const stillBounded = store.get(KV.capability.denied('t1'))!
    expect(stillBounded.tools).toHaveLength(CAPABILITY_DENIED_MAX_TOOLS)
    expect(stillBounded.total).toBe(400)
    expect(JSON.stringify(stillBounded).length).toBeLessThan(16_384)
    const aggregate = store.get(KV.capability.deniedAggregate)!
    expect(aggregate.tools).toHaveLength(CAPABILITY_DENIED_MAX_AGGREGATE_TOOLS)
    expect(aggregate.total).toBe(400)
    expect(aggregate.other).toBeGreaterThan(0)
    expect(aggregate.total).toBe(aggregateSum(aggregate))
    expect(JSON.stringify(aggregate).length).toBeLessThan(16_384)
    // A very long model-supplied tool name is not kept: past the tool bound it only increments the overflow tally.
    denials.record('t1', 'x'.repeat(10_000), 'toolNotAllowed', at)
    const afterLongName = store.get(KV.capability.denied('t1'))!
    expect(afterLongName.total).toBe(401)
    expect(JSON.stringify(afterLongName).length).toBeLessThan(16_384)
    const afterAggregate = store.get(KV.capability.deniedAggregate)!
    expect(afterAggregate.total).toBe(401)
    expect(afterAggregate.total).toBe(aggregateSum(afterAggregate))
  })
})
