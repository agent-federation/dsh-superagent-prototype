/**
 * The canonical change descriptor and its digest (`docs/design/agent-config-mutation-approval.md` §4).
 *
 * An approval authorizes one exact change, so the host describes that change itself — the configuration kind, the concrete
 * block or prompt purpose, the Source where there is one, the base revision it edits and the value the save path would accept —
 * and digests it with SHA-256 over canonical JSON. The value is parsed by exactly the schemas the save uses, so two inputs that
 * save the same block digest equally, an input the save would refuse is refused before any claim, and model prose never enters
 * a digest. The descriptor holds no reason text: its value is the schema-parsed block, which is what the panel already treats as
 * configuration, and a Source's connector secrets stay inside that Source's own validated block.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema } from '../policy.ts'

/** The configuration kinds a guarded save changes. */
export type ChangeKind = 'settings' | 'prompts' | 'policy-sync'
/** The descriptor version, so a digest that changes meaning is a new digest. */
export const DESCRIPTOR_VERSION = 1
/**
 * The canonical description of one proposed configuration change: what it changes (`kind`, `block`, `source`), the revision it
 * edits (`baseRevision`) and what it saves (the schema-parsed `value`).
 */
export interface ChangeDescriptor {
  readonly v: typeof DESCRIPTOR_VERSION
  readonly kind: ChangeKind
  /** The settings block as saved (`policy`, `eval`, `executor`, `pause`, `source:<id>`), `prompts`, or `policy` for a sync. */
  readonly block: string
  /** The Source instance id of a `source:<id>` block or of a sync; absent otherwise. */
  readonly source?: string
  /** The revision the change edits: the block's, the prompt configuration's, or the Policy block's for a sync. */
  readonly baseRevision: number
  /** The proposed value, parsed by the schema the save uses. */
  readonly value: unknown
}
/** Sort an object's keys recursively, keep array order and drop `undefined` members, so equal values serialize equally. */
export function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => canonicalJson(item))
  if (value === null || typeof value !== 'object') return value
  const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  return Object.fromEntries(entries.map(([name, item]) => [name, canonicalJson(item)]))
}
/** The SHA-256 of a value's canonical JSON, as lowercase hex: the same state always digests the same. */
export function canonicalDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalJson(value)) ?? 'null', 'utf8').digest('hex')
}
/** The descriptor with its digest, as the guard admits it and an approval covers it. */
export interface AdmittedChange { readonly descriptor: ChangeDescriptor; readonly digest: string }
/** The digest of a change descriptor: what an approval covers and what the consumption ledger claims. */
export const changeDigest = (descriptor: ChangeDescriptor): string => canonicalDigest(descriptor)

/** What a descriptor needs of the settings service: the Source registry that validates Source and Policy parts. */
export interface DescriptorSources {
  kind(id: string): unknown
  validate(id: string, value: { enabled: boolean; config: unknown }): unknown
  validatePolicy(parts: Record<string, Record<string, unknown>>): unknown
}
/** Where a descriptor reads the revision it edits. */
export interface RevisionHost { blockRevision(block: 'policy' | 'eval' | 'executor' | 'pause' | `source:${string}`): number }
/** The blocks a settings descriptor covers, as the settings service saves them. */
export const DESCRIPTOR_BLOCKS: readonly string[] = ['policy', 'eval', 'executor', 'pause']
/** Whether `block` is a block a `kind: 'settings'` descriptor covers, a Source's own included. */
export const isDescriptorBlock = (block: string): boolean =>
  DESCRIPTOR_BLOCKS.includes(block) || /^source:[a-z][a-z0-9-]*$/.test(block)
/** Why a value cannot be a change: the save would refuse it, or the block is not one a change covers. */
export class ChangeRefusal extends Error {
  constructor(readonly code: 'unknown-path' | 'invalid-change', message: string) { super(message) }
}
/** The value a `pause` save takes, which the pause path parses on its own. */
const PauseSchema = z.object({ paused: z.boolean() })
/**
 * Parse `value` exactly as the save path for `block` parses it, and describe the change that would save it. Invalid values, an
 * uninstalled Source and an unknown block are refused here, before an approval is asked for or a request claimed.
 */
export function describeSettingsChange(host: { revisions: RevisionHost; sources: DescriptorSources }, block: string,
  value: unknown): ChangeDescriptor {
  if (block !== 'pause' && !isDescriptorBlock(block)) throw new ChangeRefusal('unknown-path', `${block} is not a settings block a change describes`)
  const id = block.startsWith('source:') ? block.slice('source:'.length) : undefined
  const parsed = (() => {
    if (block === 'pause') return PauseSchema.parse(value)
    if (block === 'policy') {
      const policy = PolicyConfigSchema.parse(value)
      return { ...policy, sources: host.sources.validatePolicy(policy.sources as Record<string, Record<string, unknown>>) }
    }
    if (block === 'eval') return EvalConfigSchema.parse(value)
    if (block === 'executor') return ExecutorConfigSchema.parse(value)
    if (!host.sources.kind(id!)) throw new ChangeRefusal('unknown-path', `${block} is not an installed Source`)
    return host.sources.validate(id!, z.object({ enabled: z.boolean(), config: z.unknown() }).parse(value))
  })()
  return { v: DESCRIPTOR_VERSION, kind: 'settings', block, ...id === undefined ? {} : { source: id },
    baseRevision: host.revisions.blockRevision(block as never), value: parsed }
}
/**
 * Describe a change to the prompt configuration: the whole configuration as the save would normalize it, against the revision it
 * edits. A configuration the save would refuse is refused here.
 */
export function describePromptsChange(host: { currentRevision(): number; validate(value: unknown): unknown }, value: unknown): ChangeDescriptor {
  return { v: DESCRIPTOR_VERSION, kind: 'prompts', block: 'prompts', baseRevision: host.currentRevision(), value: host.validate(value) }
}
