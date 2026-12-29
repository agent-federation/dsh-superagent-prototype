/** Block-scoped settings validation, optimistic concurrency saves, processing pause control, and source policy synchronization. */
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { UserError, type EngineForSettings } from '../core/index.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema, policyEffects, policyVersion } from '../policy.ts'
import type { Settings as SettingsValue, SettingsBlock, SettingsOrigin, SettingsSave } from '../policy.ts'
/** The digests of the settings around one save, which its record keeps. */
export interface SettingsDigests { readonly previousDigest: string; readonly newDigest: string }
/**
 * The sink a save's record goes to when the caller owns it: the request guard of a management route, or the tool guard, writes
 * the one record with the authority it admitted. It is passed per call, never held on the settings service, so two concurrent
 * saves cannot take each other's record.
 */
export type RecordSink = (block: SettingsBlock | 'pause', origin: SettingsOrigin, digests: SettingsDigests) => void
import type { SourceHost } from '../sources/host.ts'
import { approvalDigest, recordedApproval, settingsScopes, type GuardEntry } from './mutation-guard.ts'
import { stateDigest } from './attribution.ts'
import type { HealthBoard, HealthEntry } from '../infra/health.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { resolveRoleModel } from './role-models.ts'
import { changedPaths, settingsNotice } from './notices.ts'
import { checkPrepareSyntax } from './prepare-syntax.ts'
import type { Sessions } from './sessions.ts'
import { setupChanged, type Setup } from './setup.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { ManagementAudit } from './audit.ts'

/**
 * Indicates an optimistic concurrency conflict when saving or syncing a settings block against a stale revision.
 * Thrown by `Settings.save` and `Settings.sync` and translated into an HTTP 409 response by the management routes.
 */
export class SettingsConflict extends Error {}
const now = (): string => new Date().toISOString()
/** Executor settings that control shell execution paths, prepare commands, the base clone a workspace comes from, and command shims. */
const environment = ({ executor }: SettingsValue) => JSON.stringify([executor.directory, executor.prepare, executor.baseClone, executor.baseCloneTemplate,
  executor.baseCloneRoots, executor.baseBranch, executor.blockedCommands])
/** Task routing chooses which model a Ticket's work runs on, so it changes spend: like the environment, only a person may set it. */
const routing = ({ executor }: SettingsValue) => JSON.stringify(executor.routing)

/** Schema parser, settings merger, and non-panel origin guard for one settings block kind. */
interface Block {
  parse(value: unknown, sources: SourceRegistry, id: string): unknown
  merge(settings: SettingsValue, value: unknown, id: string): SettingsValue
  guard?(current: SettingsValue, candidate: SettingsValue, origin: SettingsOrigin): void
}
export const BLOCKS: Record<'policy' | 'eval' | 'executor' | 'source', Block> = {
  policy: {
    parse: (value, sources) => {
      const policy = PolicyConfigSchema.parse(value)
      return { ...policy, sources: sources.validatePolicy(policy.sources) }
    },
    merge: (settings, value) => ({ ...settings, policy: value as SettingsValue['policy'] }),
  },
  eval: { parse: value => EvalConfigSchema.parse(value), merge: (settings, value) => ({ ...settings, eval: value as SettingsValue['eval'] }) },
  executor: {
    parse: value => ExecutorConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, executor: value as SettingsValue['executor'] }),
    // Shell execution paths and commands move only on the management route, and there only with the approval reason those
    // fields already require: an approval origin is that save, so the reason carries the control, not a panel name inferred
    // from the absence of a request field (#342). Task routing needs no reason, so it stays the panel's alone.
    guard: (current, candidate, origin) => {
      const approved = recordedApproval(origin) !== undefined
      if (origin === 'panel') return
      if (environment(current) !== environment(candidate) && !approved) throw new UserError('panelOnlyEnvironment')
      if (routing(current) !== routing(candidate)) throw new UserError('panelOnlyRouting')
    },
  },
  source: {
    parse: (value, sources, id) => sources.validate(id, z.object({ enabled: z.boolean(), config: z.unknown() }).parse(value)),
    merge: (settings, value, id) => ({ ...settings, sources: { ...settings.sources, [id]: value as SettingsValue['sources'][string] } }),
    // Only the management panel may switch source accounts.
    guard: (current, candidate, origin) => { if (origin !== 'panel' && setupChanged(current, candidate)) throw new UserError('panelOnlyAccounts') },
  },
}

/** Host dependencies used by `Settings`. */
export interface SettingsHost {
  readonly store: Pick<Store, 'settings' | 'saveSettings' | 'blockRevision' | 'atomic' | 'tickets' | 'get'>
  readonly sources: SourceRegistry
  /** Notified when a settings save changes the policy version. */
  readonly engine: EngineForSettings
  /** Health board where each source's policy sync reports under `sync:<id>`. */
  readonly health: Pick<HealthBoard, 'claim'>
  /** DSH Cordis context used to validate and resolve role models. */
  readonly context: Context
  readonly lifetime: AbortSignal
  /** Session manager through which the main Session is notified of saved settings. */
  readonly sessions: Pick<Sessions, 'notify' | 'delivery'>
  /** Source host passed to source kinds' policy syncs and label refreshes. */
  readonly sourceHost: SourceHost
  /** Setup state, account/command checks, and restart trigger when setup-read fields change. */
  readonly setup: Pick<Setup, 'configured' | 'checkAccounts' | 'blockCommands' | 'restart'>
  /**
   * The subprocess service the executor's own prepare command runs through. It is what makes the save-time syntax check of
   * `prepare` a check of the executor's shell, and it is optional only so a host without one (a unit test of the service)
   * still saves; a deployment always has it.
   */
  readonly subprocess?: SubprocessRuntime
  /** Triggers an immediate pass so work newly allowed by a settings save runs right away. */
  requestPass(): void
  /**
   * The save rule of the GitHub Source's `webhooks` block, when the ingress plugin is loaded: it starts a rotation's
   * 24-hour grace and refuses an early clear without the acknowledgement. Nothing while the row is not loaded.
   */
  webhookSaveRule?(current: Record<string, unknown>, value: unknown, topLevel?: string): unknown
  /** Notified after a save commits, so a component listening to a block can re-read it (the webhook ingress's listener). */
  saved?(block: SettingsBlock): void
  /**
   * The attributable audit, recorded for every save that changes a block: a save through a guard carries how it was authorized
   * (the Trigger it cited and the approval's digest), and one that reaches this class directly records the origin it was made
   * under. A refused save is recorded by the caller that refused it.
   */
  readonly audit?: Pick<ManagementAudit, 'record' | 'durable'>
}

/**
 * Validates and persists block-scoped settings in `Store`, enforces origin guards, and manages source policy synchronization and label refreshes.
 * `Runtime`, management HTTP routes, and main-Session tools read and save settings through it.
 * Notifies `Engine` when the policy version changes, notifies the main Session via `Sessions`, and triggers `Setup` restarts or `Passes` runs when saved settings take effect.
 * Tracks per-source synchronization status in `HealthBoard` and retries failed syncs with exponential backoff.
 */
export class Settings {
  /** Per-source `sync:<id>` health entries, claimed lazily on each source's first policy sync. */
  private readonly syncs = new Map<string, HealthEntry>()
  /** Pending exponential-backoff retry timer and last wait duration (ms) per source after a failed sync. */
  private readonly retries = new Map<string, { timer: ReturnType<typeof setTimeout>; wait: number }>()
  constructor(private readonly host: SettingsHost) {
    host.lifetime.addEventListener('abort', () => { for (const { timer } of this.retries.values()) clearTimeout(timer) }, { once: true })
  }
  /** Schedule exponential backoff retries (1 minute up to 1 hour) after a failed source sync, or clear pending retries on success. */
  private retrySync(id: string, failed: boolean): void {
    const previous = this.retries.get(id)
    if (previous) clearTimeout(previous.timer)
    this.retries.delete(id)
    if (!failed || this.host.lifetime.aborted) return
    const wait = previous ? Math.min(previous.wait * 2, 3_600_000) : 60_000
    const timer = setTimeout(() => { this.sync(id).catch(() => { /* sync() records its failure in health. */ }) }, wait)
    timer.unref?.()
    this.retries.set(id, { timer, wait })
  }
  private syncHealth(id: string): HealthEntry {
    let entry = this.syncs.get(id)
    if (!entry) this.syncs.set(id, entry = this.host.health.claim(`sync:${id}`))
    return entry
  }
  /** The Source registry the block schemas validate against: what a change descriptor parses a Source or Policy part with. */
  sources(): Pick<SourceRegistry, 'kind' | 'validate' | 'validatePolicy'> { return this.host.sources }
  /** Returns the current validated settings from `Store`. */
  current(): SettingsValue { return this.host.store.settings() }
  /**
   * Whether a save with `record` is recorded by its caller: an owner takes the save's digests and writes the one record itself
   * — a management route's request guard with the authority it admitted, the tool guard with the Trigger it cited — while a
   * caller without one gets the record this class writes under the origin the save was made for.
   */
  recordsItself(record?: RecordSink): boolean { return !this.host.audit || record !== undefined }
  /**
   * Record one applied block save with the digests of the whole settings around it, its origin and the approval it recorded.
   * A save a guard already recorded (`origin` is the guard's own tool call) records nothing here: one change, one record.
   */
  private record(block: SettingsBlock | 'pause', origin: SettingsOrigin, digests: SettingsDigests, record?: RecordSink): void {
    const audit = this.host.audit
    if (!audit) return
    if (record) return record(block, origin, digests)
    // A tool save is recorded by the tool guard that admitted it, with the Trigger it cited; nothing is recorded here.
    if (origin === 'tool') return
    const approval = recordedApproval(origin)
    const authorization: GuardEntry['authorization'] = { principal: 'operator', scope: settingsScopes(block).join(' '),
      ...approval === undefined ? {} : { approval: approvalDigest(approval) } }
    // The actor is the origin the save was made under, named as both its operator and its credential: a save reaches this
    // class only from the panel route, a policy sync or code, and the guard records its own tool saves before this point.
    audit.record({ operatorId: origin, credentialId: origin, scopes: [] },
      { action: 'mutation', actor: origin, scope: 'settings:write', authorization,
        target: { kind: block.startsWith('source:') ? 'source' : 'settings', id: block }, ...digests, result: 'applied' })
  }
  /**
   * Returns an overview of all settings blocks with their current block revisions: full values for `pause`, `eval`, and
   * `executor`; rule summaries and allowed-sender counts for `policy`; and instance status switches for `sources` (with `read: 'settings/<block>'` paths for full block reads).
   */
  view() {
    const { store, sources } = this.host
    const settings = store.settings(), revision = (block: SettingsSave) => store.blockRevision(block)
    const { rules, sources: parts } = settings.policy
    return { revision: store.get(KV.settings.revision) ?? 0,
      pause: { revision: revision('pause'), value: { paused: settings.paused } },
      eval: { revision: revision('eval'), value: settings.eval },
      executor: { revision: revision('executor'), value: settings.executor },
      policy: { revision: revision('policy'), rules: rules.map(rule => ({ id: rule.id, name: rule.name, enabled: rule.enabled })),
        allowed: Object.fromEntries(Object.entries(parts).map(([id, part]) => [id, part.allowed.length])), read: 'settings/policy' },
      sources: sources.instances(settings).map(({ id, kind, enabled, installed }) =>
        ({ id, kind, enabled, installed, revision: revision(`source:${id}`), read: `settings/source:${id}` })) }
  }
  /**
   * Returns one settings block as accepted by `save` (`policy`, `eval`, `executor`, `pause` holding `{ paused }`, or
   * `source:<id>` holding `{ enabled, config }`) along with its current block revision.
   * @throws UserError (`unknownBlock`) when no such settings block exists.
   */
  block(block: string): { block: string; revision: number; value: unknown } {
    const { store, sources } = this.host
    const settings = store.settings(), id = block.startsWith('source:') ? block.slice('source:'.length) : undefined
    const instance = id === undefined ? undefined : sources.instances(settings).find(item => item.id === id)
    const value = block === 'pause' ? { paused: settings.paused } : block === 'policy' || block === 'eval' || block === 'executor' ? settings[block]
      : instance ? { enabled: instance.enabled, config: instance.config } : undefined
    if (value === undefined) throw new UserError('unknownBlock', { block })
    return { block, revision: store.blockRevision(block as SettingsSave), value }
  }
  /**
   * Validates and saves one settings block against its `revision`; a no-op save records no new revision, a changed policy
   * version notifies affected open tickets, and changing a setup-read field (`SETUP_FIELDS`, such as an account CLI) or any
   * change saved while waiting for setup (`!this.host.setup.configured()`) restarts `dsh-superagent` so setup runs again.
   * @param origin - Caller origin; restricts execution-environment and account-CLI changes to `'panel'` or a save that recorded
   * an approval reason (a guardrail against prompt-injected tool calls, not an OS security boundary, since agents run shell
   * commands; `origin` has no default so no caller receives panel privileges implicitly).
   * @returns Save outcome with the block's current `revision`, whether `policy_changed`, whether `restarting`, and `context_delivery` status (`'injected'` or `'pending'`).
   * @throws SettingsConflict when `block`'s revision changed before or during validation checks.
   * @throws UserError | z.ZodError when `block` is unknown, the source is not installed, `value` is invalid (such as an `executor` block carrying `paused`, which only `pause` sets), a non-panel `origin` changes panel-only fields, or a role-model or account check fails.
   */
  async save(block: SettingsBlock, value: unknown, revision: number, origin: SettingsOrigin, record?: RecordSink) {
    const { store, sources, engine, sessions } = this.host
    const stale = () => revision !== store.blockRevision(block)
    if (stale()) throw new SettingsConflict('Settings changed. Reload before saving.')
    const id = block.startsWith('source:') ? block.slice(7) : block
    const kind = block.startsWith('source:') ? 'source' : block
    if (!(kind in BLOCKS)) throw new UserError('unknownBlock', { block })
    const rules = BLOCKS[kind as keyof typeof BLOCKS]
    if (kind === 'source' && !sources.kind(id)) throw new UserError('sourceNotInstalled', { source: id })
    // The GitHub Source's `webhooks` block has its own save rule while the ingress plugin is loaded: a rotation keeps
    // the old secret for 24 hours, and clearing it early needs the acknowledgement (docs/018 §4).
    let submitted = value
    if (id === 'github' && this.host.webhookSaveRule) {
      const stored = (store.settings().sources.github?.config ?? {}) as Record<string, unknown>
      const topLevel = typeof (value as { secretRef?: unknown })?.secretRef === 'string' ? String((value as { secretRef: string }).secretRef) : undefined
      submitted = this.host.webhookSaveRule(stored, value, topLevel)
    }
    const parsed = rules.parse(submitted, sources, id)
    if (kind === 'executor') {
      // A prepare script the Executor's own shell cannot parse is refused here, by this save, and nothing is stored (#345).
      // `blockedCommands` needs no second check: `CommandNameSchema` in policy.ts is the block's rule, so every path
      // into a save already refuses an entry that is not a command name, with the issue that names the field.
      if (this.host.subprocess) await checkPrepareSyntax(this.host.subprocess, parsed, this.host.lifetime)
    }
    const current = store.settings()
    const candidate = rules.merge(current, parsed, id)
    const model = block === 'eval' ? candidate.eval.model : block === 'executor' ? candidate.executor.model : null
    const previous = block === 'eval' ? current.eval.model : block === 'executor' ? current.executor.model : null
    /**
     * Resolve a route through the live provider, or refuse the save naming the model that is not available. `field` names the
     * setting it came from, as `executor.model` or `executor.routing.tasks.coding`, so a refused route says which one.
     */
    const check = async (route: NonNullable<typeof model>, field: string) => {
      try { await resolveRoleModel(this.host.context, route) }
      catch (error) { throw new UserError('modelUnavailable', { block: field, error: error instanceof Error ? error.message : String(error) }) }
    }
    if (model && JSON.stringify(model) !== JSON.stringify(previous)) await check(model, block)
    if (block === 'executor') {
      // Every configured task route is checked on every save, not only the ones this save changed: saving an unrelated executor
      // setting must not carry a route the provider has since dropped back into service, because the next accepted Ticket of that
      // class would store it and fail at launch. A null row is not a route and is not checked.
      const after = candidate.executor.routing.tasks
      for (const task of Object.keys(after) as (keyof typeof after)[]) {
        const route = after[task]
        if (route) await check(route, `executor.routing.tasks.${task}`)
      }
    }
    rules.guard?.(current, candidate, origin)
    if (setupChanged(current, candidate)) await this.host.setup.checkAccounts(block, candidate)
    if (stale()) throw new SettingsConflict('Settings changed during the checks. Reload before saving.')
    // Re-read current settings after async checks in case unrelated blocks were saved concurrently.
    const old = store.settings()
    const settings = rules.merge(old, parsed, id)
    if (JSON.stringify(SettingsSchema.parse(settings)) === JSON.stringify(old)) {
      const delivery = await sessions.delivery(`settings:${block}`)
      return { saved: true, revision: store.blockRevision(block), policy_changed: false, restarting: false, context_delivery: delivery }
    }
    const restarting = setupChanged(old, settings) || !this.host.setup.configured()
    const before = policyVersion(old), after = policyVersion(settings)
    const scope = (version: SettingsValue) => ({
      scope: (input: { source: string; meta: Record<string, unknown> }) => this.host.sources.scope(input, version) })
    const effects = before === after ? new Map() : policyEffects(store.tickets.open(), old, SettingsSchema.parse(settings), scope)
    const notified = [...effects.keys()]
    const next = SettingsSchema.parse(settings)
    // The applied change and its attributable record commit together: a save that cannot be recorded does not happen.
    store.atomic(() => {
      store.saveSettings(next, { source: origin, block, policyVersion: after, policyChanged: before !== after, notified })
      this.record(block, origin, { previousDigest: stateDigest(SettingsSchema.parse(old)), newDigest: stateDigest(next) }, record)
      if (origin !== 'tool') sessions.notify(...settingsNotice(block, changedPaths(old, settings)))
      if (before !== after) engine.policyChanged(before, after, effects)
    })
    // Rewrite worker command shims immediately when `blockedCommands` changes.
    const blocked = settings.executor.blockedCommands
    const changed = blocked.join(' ') !== old.executor.blockedCommands.join(' ')
    if (changed) await this.host.setup.blockCommands(blocked)
    // When restarting, the notice stays pending until after the restart; `setup.restart()` defers until this call returns.
    const delivery = restarting ? 'pending' : await sessions.delivery(`settings:${block}`)
    if (restarting) this.host.setup.restart()
    else this.host.requestPass()
    // After the change is durable: a listener re-reads the block it watches, such as the webhook ingress's listener.
    this.host.saved?.(block)
    return { saved: true, revision: store.blockRevision(block), policy_changed: before !== after, restarting, context_delivery: delivery }
  }
  /**
   * Pauses or resumes processing (new evaluations, worker dispatch, and channel delivery, while Sources continue recording
   * Triggers); saved in its own `'pause'` block so concurrent `executor` edits remain valid across it.
   * @returns Whether processing is now paused (`{ paused }`).
   */
  async pause(paused: boolean, origin: SettingsOrigin, record?: RecordSink): Promise<{ paused: boolean }> {
    const { store, sessions } = this.host
    const old = store.settings()
    if (old.paused === paused) return { paused }
    const next = SettingsSchema.parse({ ...old, paused })
    store.atomic(() => {
      const revision = { source: origin, block: 'pause' as const, policyVersion: policyVersion(old), policyChanged: false, notified: [] }
      store.saveSettings(next, revision)
      this.record('pause', origin, { previousDigest: stateDigest(SettingsSchema.parse(old)), newDigest: stateDigest(next) }, record)
      if (origin !== 'tool') sessions.notify(...settingsNotice('pause', ['paused']))
    })
    await sessions.delivery('settings:pause')
    this.host.requestPass()
    return { paused }
  }
  /** Returns the IDs of installed, enabled Sources whose policy section can synchronize now (empty while setup is not configured). */
  syncable(): string[] {
    const { sources } = this.host
    if (!this.host.setup.configured()) return []
    return sources.instances().filter(instance => instance.installed && instance.enabled).flatMap(instance => {
      const sync = sources.kind(instance.id)?.policy?.sync
      const part = sources.policyPart(instance.id)
      return sync && part && sync.ready(part) ? [instance.id] : []
    })
  }
  /**
   * Synchronizes source `id`'s policy section from its external source of truth, saves it as a `'policy'` revision when
   * changed, and records the outcome in the `sync:<id>` health entry (scheduling exponential-backoff retries via `retrySync` on failure).
   * @returns The synchronized policy section for `id`.
   * @throws UserError (`nothingToSync`) when `id` cannot sync now, `SettingsConflict` if the `'policy'` block changed during synchronization, or the underlying sync error on failure.
   */
  async sync(id: string, record?: RecordSink) {
    const { store, sources } = this.host
    if (!this.syncable().includes(id)) throw new UserError('nothingToSync', { source: id })
    const health = this.syncHealth(id)
    try {
      const revision = store.blockRevision('policy')
      const part = await sources.kind(id)!.policy!.sync!.run(this.host.sourceHost, sources.policyPart(id)!, this.host.lifetime)
      if (revision !== store.blockRevision('policy')) throw new SettingsConflict('Policy changed during synchronization. Retry with the current settings.')
      const policy = store.settings().policy
      // Skip saving a new revision when the synced list is unchanged.
      if (JSON.stringify(part) !== JSON.stringify(policy.sources[id])) {
        await this.save('policy', { ...policy, sources: { ...policy.sources, [id]: part } }, revision, 'sync', record)
      }
      health.set({ state: 'ready', detail: `${part.allowed.length} allowed`, at: now() })
      this.retrySync(id, false)
      return part
    } catch (error) {
      health.set({ state: 'error', detail: String(error), at: now() })
      this.retrySync(id, true)
      throw error
    }
  }
  /**
   * Rereads a Source's display names (such as Feishu chat names) immediately.
   * @returns Sorted display names (`{ added }`) that were not present in the stored label map before this read.
   * @throws UserError (`noLabels`) when the Source has no label refresh; rethrows a failed read, keeping the stored list.
   */
  async refreshLabels(id: string): Promise<{ added: string[] }> {
    const { store, sources } = this.host
    const instance = sources.instance(id)
    const kind = instance && sources.kind(instance.kind)
    if (!kind?.refreshLabels) throw new UserError('noLabels')
    const before = store.get(KV.sources.labels(id)) ?? {}
    const after = await kind.refreshLabels(this.host.sourceHost)
    return { added: Object.entries(after).filter(([key]) => !(key in before)).map(([, name]) => name).sort((a, b) => a.localeCompare(b)) }
  }
}
