import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RESOURCES } from '../src/app/resources.ts'
import { EXECUTOR_RESOURCES, MAX_SUBAGENT_DEPTH, capabilityRefusal, capabilityRoots, type CapabilityRoots }
  from '../src/app/capabilities.ts'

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
      'orchestrator_thread_follow', 'orchestrator_trigger_handback'])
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
