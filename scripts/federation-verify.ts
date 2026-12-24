#!/usr/bin/env node
/** @module federation-verify */
/**
 * The operator's federation verifier (#162, and the trust lifecycle of #181, slice 3 of the #171 decision).
 *
 * Read-only by default. It prints a receipt and never contacts a peer, edits an index, creates a Ticket or changes Policy. Three commands can write,
 * and each writes only what the operator asked for, into the store they named:
 *
 *   federation-verify.ts <announcement.json> --trust <trust.json> [--state <state.json>] [--now <ISO timestamp>]
 *       the #162 verifier: one signed announcement against one out-of-band anchor and, optionally, a last-seen state file.
 *       Exit 0 suggested, 1 no suggestion, 2 unreadable input.
 *
 *   federation-verify.ts verify-proposal (--pin <pin.json> | --pin-dir <directory>) <proposal.json>... [--now <ISO timestamp>]
 *       reviews `trust-update` and `trust-transition` proposals against the accepted pin and the state beside it (#179, #180). Read-only: it prints
 *       one receipt per proposal and the effect an acceptance would have. Exit 0 every proposal is acceptable, 1 a proposal is refused, 2 unreadable
 *       input or an unreadable pin.
 *
 *        federation-verify.ts trust-accept (--pin <pin.json> | --pin-dir <directory>) <proposal.json>... [--now <ISO timestamp>] [--dry-run]
 *       accepts the reviewed proposals into pin version n + 1, under the store lock. Exit 0 accepted (with `--dry-run`: acceptable), 1 nothing to
 *       accept, 2 unreadable input or a refused pin or state. A refusal writes no file.
 *
 *        federation-verify.ts rebootstrap (--pin <pin.json> | --pin-dir <directory>)
 *       (--witness <witness.json> | --announcement <announcement.json>) --operator <name> [--now <ISO timestamp>]
 *       installs a witnessed replacement pin (018 section 12.3), or admits the current announcement as the accepted content after a lost store.
 *       Exit 0 written, 1 refused, 2 unreadable input.
 *
 * The pin directory holds `trust.pin.json`, `trust.state.json` and `trust.state.digest`. Every refusal names a stable failure code and one sentence,
 * and a refused invocation leaves the store byte-identical: the decision happens before the first write, and the write checks once more that nothing
 * changed meanwhile. A crashed run can leave `trust.lock`; after confirming no verifier is running, remove that file by hand. The verifier never
 * removes a lock it did not acquire.
 *
 * Nothing here is wired into the plugin, and a receipt stays `suggested`: a human decides, and the destination admits independently.
 */
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { RepositorySchema } from '../src/federation/announcement.ts'
import type { FederationState, SeenGeneration } from '../src/federation/verify.ts'
import { MemoryFederationState, observeAnnouncement } from '../src/federation/verify.ts'
import {
  acceptPin, applyAcceptedPinState, pinDigest, readPin, verifyProposal, type AcceptRecordState, type Pin, type ProposalReview, type TrustRead,
} from '../src/federation/trust.ts'
import {
  checkPinVersion, emptyTrustState, readInstanceState, readState, rebootstrappedState, stateDigest, withInstance, type FederationInstanceState,
  type TrustState,
} from '../src/federation/state.ts'
import { verifyRebootstrapWitness } from '../src/federation/witness.ts'
import { evaluateAnnouncement } from '../src/federation/lifecycle.ts'
import { announcementContent, announcementContentDigest } from '../src/federation/announcement.ts'
import {
  StoreLockedError, StoreWriteError, acceptanceWrites, commitWrites, pinFileText, readPinText, readStateDigestText, readStateText, readStorePin,
  stateDigestFileText, stateFileText, storeDirectory, storePaths, withStoreLock, type StorePaths,
} from '../src/federation/store.ts'

const USAGE = `usage: federation-verify.ts <announcement.json> --trust <trust.json> [--state <state.json>] [--now <ISO timestamp>]
       federation-verify.ts verify-proposal (--pin <pin.json> | --pin-dir <dir>) <proposal.json>... [--now <ISO timestamp>]
       federation-verify.ts trust-accept (--pin <pin.json> | --pin-dir <dir>) <proposal.json>... [--now <ISO timestamp>] [--dry-run]
       federation-verify.ts rebootstrap (--pin <pin.json> | --pin-dir <dir>) (--witness <witness.json> | --announcement <announcement.json>) --operator <name> [--now <ISO timestamp>]

exit status: 0 suggested, accepted or written; 1 no suggestion, refused or nothing to accept; 2 bad invocation or unreadable input`

/** What one command reports: the document printed on stdout, one sentence on stderr, and the process exit status. */
export interface CommandResult {
  readonly exitCode: 0 | 1 | 2
  readonly output: unknown
  /** A sentence for a refusal or an unreadable input; absent when the command succeeded. */
  readonly error?: string
}

const TRUST_COMMANDS = ['verify-proposal', 'trust-accept', 'rebootstrap'] as const
type TrustCommand = typeof TRUST_COMMANDS[number]
const isTrustCommand = (value: string | undefined): value is TrustCommand =>
  value !== undefined && (TRUST_COMMANDS as readonly string[]).includes(value)

/** A bad invocation: no file was read and nothing was written. */
class InvocationError extends Error {}
/** A named input that cannot be read at all: an absent or unparseable file, never a refusal of its content. */
class InputError extends Error {}

const TrustFileSchema = z.object({
  instanceId: z.string().trim().min(1),
  keyId: z.string().trim().min(1),
  publicKey: z.string().trim().min(1),
  repository: RepositorySchema,
}).strict()
type TrustFile = z.infer<typeof TrustFileSchema>
const StateFileSchema = z.record(z.string(), z.object({ generation: z.number().int().nonnegative(),
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/) }).strict())
type StateFile = Record<string, SeenGeneration>

/** `--pin-dir` as the operator wrote it, as `pinDir`; every command takes it. */
const withPinDir = (argv: readonly string[]): string[] => argv.map(argument => argument === '--pin-dir' ? '--pinDir' : argument)

/** The arguments of one invocation, with exactly the options that command takes: an option another command owns is a bad invocation. */
function options(argv: readonly string[], allowed: readonly string[], flags: readonly string[] = []): {
  values: Record<string, string | boolean | undefined>; positionals: string[]
} {
  try {
    return parseArgs({ args: [...argv], allowPositionals: true,
      options: { ...Object.fromEntries(allowed.map(name => [name, { type: 'string' as const }])),
        ...Object.fromEntries(flags.map(name => [name, { type: 'boolean' as const }])) } })
  } catch (error) { throw new InvocationError((error as Error).message) }
}

/** `--now`, or the wall clock: one instant for the whole command, so a review and its acceptance cannot straddle a second. */
function instant(value: string | boolean | undefined): number {
  if (value === undefined) return Date.now()
  if (typeof value !== 'string') throw new InvocationError('--now takes an ISO timestamp')
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) throw new InvocationError('--now is not a timestamp')
  return parsed
}

/** One named input file, read as text; an absent or unreadable file is exit 2, not a refusal of its content. */
function readInput(path: string | boolean | undefined, name: string): string {
  if (path === undefined) throw new InvocationError(`${name} is required`)
  if (typeof path !== 'string') throw new InvocationError(`${name} takes a path`)
  // NOSONAR: an operator CLI argument; the bytes are untrusted document input to the readers that follow.
  try { return readFileSync(path, 'utf8') } catch (error) { throw new InputError(`unreadable ${name} ${path}: ${(error as Error).message}`) }
}

/** The operator's store: `--pin-dir`, or the directory of the `--pin` file. */
function storeFor(values: Record<string, string | boolean | undefined>): StorePaths {
  const directory = storeDirectory({ ...(typeof values.pin === 'string' ? { pin: values.pin } : {}),
    ...(typeof values.pinDir === 'string' ? { pinDir: values.pinDir } : {}) })
  if (directory === undefined) throw new InvocationError('one of --pin or --pin-dir is required')
  return storePaths(directory)
}

// -------------------------------------------------------------------------------------------------------------------------------
// #162: one announcement against one anchor.
// -------------------------------------------------------------------------------------------------------------------------------

/** One verifier at a time may own a state file; the lock is the read/check/write transaction's exclusion. */
class StateLock {
  private readonly lockPath: string
  private readonly fd: number
  constructor(statePath: string) {
    this.lockPath = `${statePath}.lock`
    // NOSONAR: lock path derives from the operator's state path; this is a host-operator CLI, not Worker/LLM input.
    try { this.fd = openSync(this.lockPath, 'wx', 0o600) } // NOSONAR
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error(`state is in use by another verifier; if none is running, remove ${this.lockPath} after confirming it is stale`)
      throw error
    }
  }
  release(): void {
    try { closeSync(this.fd) } catch { /* best effort */ }
    try { unlinkSync(this.lockPath) } catch { /* best effort */ } // NOSONAR: same operator state lock.
  }
}

/** The #162 state file: last-seen generations, one entry per instance. */
class FileState implements FederationState {
  private readonly values = new Map<string, SeenGeneration>()
  private readonly path: string
  constructor(path: string, values: StateFile = {}) {
    this.path = path
    for (const [key, value] of Object.entries(values)) this.values.set(key, value)
  }
  get(instanceId: string): SeenGeneration | undefined { return this.values.get(instanceId) }
  set(instanceId: string, seen: SeenGeneration): void { this.values.set(instanceId, seen) }
  persist(): void {
    const next = Object.fromEntries([...this.values.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    const temporary = `${this.path}.tmp`
    // NOSONAR: state path is an operator CLI argument, not Worker/LLM input; this verifier is host-operator only.
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 }) // NOSONAR
    renameSync(temporary, this.path) // NOSONAR: same operator-supplied state path.
  }
}

/** The #162 command: one announcement, one anchor, an optional last-seen state file. */
function observe(argv: readonly string[]): CommandResult {
  let values: { trust?: string; state?: string; now?: string }
  let positionals: string[]
  try {
    ({ values, positionals } = parseArgs({ args: [...argv], allowPositionals: true,
      options: { trust: { type: 'string' }, state: { type: 'string' }, now: { type: 'string' } } }))
  } catch { return { exitCode: 2, output: null, error: USAGE } }
  if (positionals.length !== 1 || !values.trust) return { exitCode: 2, output: null, error: USAGE }
  const [announcementPath] = positionals
  let trust: TrustFile
  // NOSONAR: the trust path is an operator CLI argument; no model or Worker supplies it.
  try { trust = TrustFileSchema.parse(JSON.parse(readFileSync(values.trust, 'utf8'))) } // NOSONAR
  catch (error) { return { exitCode: 2, output: null, error: `federation-verify: unreadable trust file: ${error instanceof Error ? error.message : String(error)}` } }
  let rawAnnouncement: Buffer
  let announcement: unknown
  // NOSONAR: the announcement path is an operator CLI argument; the bytes are untrusted input to the verifier.
  try { rawAnnouncement = readFileSync(announcementPath!); announcement = JSON.parse(rawAnnouncement.toString('utf8')) } // NOSONAR
  catch (error) { return { exitCode: 2, output: null, error: `federation-verify: unreadable announcement: ${error instanceof Error ? error.message : String(error)}` } }
  let state: FileState | MemoryFederationState = new MemoryFederationState()
  let lock: StateLock | undefined
  if (values.state) {
    try {
      lock = new StateLock(values.state)
      // NOSONAR: the state path is an operator CLI argument; no model or Worker supplies it.
      const parsed = existsSync(values.state) ? StateFileSchema.parse(JSON.parse(readFileSync(values.state, 'utf8'))) : {} // NOSONAR
      state = new FileState(values.state, parsed)
    } catch (error) {
      lock?.release()
      return { exitCode: 2, output: null, error: `federation-verify: unreadable state: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  try {
    let now = Date.now()
    if (values.now !== undefined) {
      const parsed = Date.parse(values.now)
      if (!Number.isFinite(parsed)) return { exitCode: 2, output: null, error: 'federation-verify: --now is not a timestamp' }
      now = parsed
    }
    const observation = observeAnnouncement(announcement, trust, state, now, rawAnnouncement)
    if (values.state && state instanceof FileState && observation.receipt.decision === 'suggested') {
      try { state.persist() } catch (error) {
        return { exitCode: 2, output: null, error: `federation-verify: failed to persist state: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    return { exitCode: observation.receipt.suggested ? 0 : 1, output: observation.receipt }
  } finally { lock?.release() }
}
// -------------------------------------------------------------------------------------------------------------------------------
// The trust lifecycle: the store, the accepted pin and the state beside it.
// -------------------------------------------------------------------------------------------------------------------------------

/** The instance a pin text names, read defensively: the state is looked up by it before the pin itself is validated. */
function pinInstanceOf(text: string): string {
  try { const value = JSON.parse(text) as { instanceId?: unknown }; return typeof value.instanceId === 'string' ? value.instanceId : '' }
  catch { return '' }
}

/** The store as one command read it: the accepted pin, and the state with the refusal that stopped reading it. */
interface StoreRead {
  readonly pin: Pin
  /** The state document, or `undefined` when it is missing or unreadable. */
  readonly state?: TrustState
  readonly stateFailure?: 'state_missing' | 'state_unreadable'
  readonly stateDetail?: string
}

/**
 * Reads the pin and the state of one store. The pin is refused (`TrustRead`'s failure, exit 2) when it is unreadable, behind the state store or
 * duplicated; a state that is missing or unreadable is reported rather than thrown, because the acceptance and the rebootstrap have something to say
 * about it.
 */
function readStore(store: StorePaths): TrustRead<StoreRead> {
  const pinText = readPinText(store)
  if (pinText === undefined)
    return { ok: false, failure: 'pin_invalid', detail: `no pin at ${store.pinPath}: copy the accepted pin there before running this command` }
  const stateRead = readState(readStateText(store))
  const known = stateRead.ok ? stateRead.state.instances[pinInstanceOf(pinText)] : undefined
  const pin = readStorePin(store, known === undefined ? {} : { lastAcceptedVersion: known.pinVersion })
  if (!pin.ok) return pin
  return stateRead.ok ? { ok: true, pin: pin.pin, state: stateRead.state }
    : { ok: true, pin: pin.pin, stateFailure: stateRead.failure, stateDetail: stateRead.detail }
}

/** The report of a state beside the pin that cannot be read: the refusal `readState`, and every command after it, answers with. */
const unreadableState = (read: StoreRead): { failure: string; detail: string } =>
  ({ failure: read.stateFailure ?? 'state_missing', detail: read.stateDetail ?? '' })

/** The state's record of the pin's instance, when the store has a readable state. */
const instanceOf = (read: StoreRead): FederationInstanceState | undefined => {
  if (read.state === undefined) return undefined
  const found = readInstanceState(read.state, read.pin.instanceId)
  return found.ok ? found.instance : undefined
}

/** The accept record `verifyProposal` reads: the epoch owner and the accepted content, when the store holds one. */
const acceptRecord = (instance: FederationInstanceState | undefined): AcceptRecordState['lastAccepted'] | undefined => {
  const accepted = instance?.lastAccepted
  if (accepted === undefined) return undefined
  return { keyId: accepted.keyId, generation: accepted.generation, contentDigest: accepted.contentDigest, epoch: accepted.epoch,
    ...(accepted.epochKey === undefined ? {} : { epochKey: accepted.epochKey }),
    ...(accepted.nextKeyId === undefined ? {} : { nextKeyId: accepted.nextKeyId }),
    ...(accepted.transition === undefined ? {} : { transition: accepted.transition }),
    acceptedAt: accepted.acceptedAt,
    ...(accepted.windowOpenedAt === undefined ? {} : { windowOpenedAt: accepted.windowOpenedAt }),
    ...(accepted.closedAt === undefined ? {} : { closedAt: accepted.closedAt }) }
}

/** The review of one store's proposals at one instant, against the pin and the accept record the store holds. */
function reviewStore(store: StoreRead, documents: readonly string[], now: number): ProposalReview {
  const record = acceptRecord(instanceOf(store))
  return verifyProposal({ pin: store.pin, documents, now, ...(record === undefined ? {} : { accepted: record }) })
}

/** The proposals of one invocation, read as delivered, in the order the operator gave them. */
function proposalsOf(positionals: readonly string[]): string[] {
  if (positionals.length === 0) throw new InvocationError('at least one proposal is required')
  return positionals.map(path => {
    // NOSONAR: an operator CLI argument; the text is untrusted document input to verifyProposal.
    try { return readFileSync(path, 'utf8') } catch (error) { throw new InputError(`unreadable proposal ${path}: ${(error as Error).message}`) } // NOSONAR: operator CLI argument; document content is untrusted input to verifyProposal.
  })
}

/** The first refused receipt, as one sentence, or `undefined` when every proposal is acceptable. */
const firstRefusal = (review: ProposalReview): { failure: string; detail: string } | undefined => {
  const refused = review.receipts.find(receipt => !receipt.acceptable)
  return refused === undefined ? undefined : { failure: refused.failure ?? 'refused', detail: refused.detail ?? `${refused.kind} is refused` }
}

/** `verify-proposal`: a read-only review, one receipt per proposal and the effect an acceptance would have. */
function verifyProposalCommand(argv: readonly string[]): CommandResult {
  const { values, positionals } = options(argv, ['pin', 'pinDir', 'now'])
  const store = storeFor(values)
  const now = instant(values.now)
  const documents = proposalsOf(positionals)
  const read = readStore(store)
  if (!read.ok) return { exitCode: 2, output: read, error: `federation-verify: unreadable pin: ${read.failure}: ${read.detail}` }
  // a state that cannot be read is not something to review against: the ordinary ladder would answer `state_missing`, never a review
  if (read.state === undefined) return { exitCode: 2, output: unreadableState(read), error: `federation-verify: ${unreadableState(read).detail}` }
  const review = reviewStore(read, documents, now)
  const refusal = firstRefusal(review)
  const report = {
    command: 'verify-proposal',
    instanceId: read.pin.instanceId,
    pinVersion: review.pinVersion,
    pinDigest: review.pinDigest,
    nextVersion: review.nextVersion,
    state: 'present',
    acceptable: refusal === undefined,
    effect: { addKeys: review.newKeys, revokeKeys: review.newRevocations,
      transition: review.acceptedTransition === undefined ? null : review.acceptedTransition.transition.next.keyId },
    receipts: review.receipts,
  }
  return { exitCode: refusal === undefined ? 0 : 1, output: report,
    ...(refusal === undefined ? {} : { error: `federation-verify: a proposal is refused: ${refusal.failure}: ${refusal.detail}` }) }
}

/** The result of an acceptance command: the document printed and, when it was written, the store as it now stands. */
interface AcceptanceOutcome {
  readonly exitCode: 0 | 1 | 2
  readonly output: unknown
  readonly error?: string
}

/**
 * `trust-accept`: the reviewed proposals become pin version n + 1, written under the store lock. Every gate runs before the first write: an
 * unreadable pin or state, a pin the state disagrees with, a review with nothing to accept and a review that changed since its receipts all refuse
 * here, and a refusal leaves every file byte-identical.
 */
function trustAcceptCommand(argv: readonly string[]): CommandResult {
  const { values, positionals } = options(argv, ['pin', 'pinDir', 'now'], ['dry-run'])
  const store = storeFor(values)
  const now = instant(values.now)
  const dryRun = values['dry-run'] === true
  const documents = proposalsOf(positionals)
  const outcome = locked(store, (): AcceptanceOutcome => {
    const read = readStore(store)
    if (!read.ok) return { exitCode: 2, output: read, error: `federation-verify: unreadable pin: ${read.failure}: ${read.detail}` }
    if (read.state === undefined) return { exitCode: 2, output: unreadableState(read), error: `federation-verify: ${unreadableState(read).detail}` }
    const found = readInstanceState(read.state, read.pin.instanceId)
    if (!found.ok) return { exitCode: 2, output: { failure: found.failure, detail: found.detail },
      error: `federation-verify: no state for ${read.pin.instanceId}: ${found.detail}` }
    const version = checkPinVersion(found.instance, read.pin)
    if (!version.ok) return { exitCode: 2, output: { failure: version.failure, detail: version.detail },
      error: `federation-verify: ${version.failure}: ${version.detail}` }
    const record = acceptRecord(found.instance)
    // an acceptance reads the accept record; a store that admitted no content yet is read-only (018 section 12), and `acceptPin` says so
    if (record === undefined)
      return { exitCode: 2, output: { failure: 'state_missing', detail: `the state holds no accepted content for ${read.pin.instanceId}: read-only until a rebootstrap` },
        error: `federation-verify: state_missing: the state holds no accepted content for ${read.pin.instanceId}; run rebootstrap --announcement first` }
    const review = reviewStore(read, documents, now)
    const accepted = acceptPin({ pin: read.pin, state: { pinVersion: found.instance.pinVersion, lastAccepted: record },
      review, now })
    if (!accepted.ok) {
      const refusal = firstRefusal(review)
      return { exitCode: 1, output: { command: 'trust-accept', accepted: false, written: false, failure: accepted.failure, detail: accepted.detail,
        pinVersion: read.pin.version, effect: refusal, receipts: review.receipts },
        error: `federation-verify: refused ${accepted.failure}: ${accepted.detail}` }
    }
    const nextInstance = applyAcceptedPinState(found.instance, accepted.accepted.state)
    const nextState = withInstance(read.state, read.pin.instanceId, nextInstance, now)
    if (!dryRun)
      commitWrites(acceptanceWrites(store, accepted.accepted.pin, nextState,
        { pin: readPinText(store), state: readStateText(store), stateDigest: readStateDigestText(store) }))
    return { exitCode: 0, output: { command: 'trust-accept', accepted: true, written: !dryRun,
      pinVersion: accepted.accepted.pin.version, pinDigest: pinDigest(accepted.accepted.pin),
      stateDigest: stateDigest(nextState), receipts: review.receipts } }
  })
  return { exitCode: outcome.exitCode,
    output: dryRun && typeof outcome.output === 'object' && outcome.output !== null ? { ...outcome.output, dryRun: true } : outcome.output,
    ...(outcome.error === undefined ? {} : { error: outcome.error }) }
}

/**
 * `rebootstrap`: the two explicit operator starts of 018 section 12, each writing the state a lost or replaced store needs.
 *
 * - `--witness <artifact>` installs a witnessed replacement pin (section 12.3): the artifact is verified against the accepted pin, and the replacement
 *   becomes `trust.pin.json`; the replacement it carries starts the state's chain (`pinVersion` is 1) and admits no content, so the instance stays
 *   read-only until an announcement rebootstrap or a restore admits content. The pin the artifact names as its `previous` must be the one the store
 *   holds: a refused witness leaves it byte-identical.
 * - `--announcement <current>` admits the current announcement as the accepted content (section 12) under the pin's current version, recorded as a
 *   rebootstrap mark, never as an acceptance. It is the only way a store with no accepted content admits any: the ordinary ladder says
 *   `state_missing` instead.
 *
 * Both require `--operator`: the rebootstrap is an operator action, and the state keeps who ran it.
 */
function rebootstrapCommand(argv: readonly string[]): CommandResult {
  const { values, positionals } = options(argv, ['pin', 'pinDir', 'now', 'witness', 'announcement', 'operator'])
  if (positionals.length > 0) throw new InvocationError(`${positionals.length} unexpected argument(s): the rebootstrap takes no positional argument`)
  const store = storeFor(values)
  const now = instant(values.now)
  const operator = values.operator
  if (typeof operator !== 'string' || operator.trim() === '' || operator.length > 120)
    throw new InvocationError('--operator <name> is required: a rebootstrap records who ran it')
  if ((values.witness === undefined) === (values.announcement === undefined))
    throw new InvocationError('exactly one of --witness or --announcement is required')
  const outcome = locked(store, (): AcceptanceOutcome => values.witness !== undefined
    ? witnessRebootstrap(store, readInput(values.witness, 'witness'), operator, now)
    : announcementRebootstrap(store, readInput(values.announcement, 'announcement'), operator, now))
  return { exitCode: outcome.exitCode, output: outcome.output, ...(outcome.error === undefined ? {} : { error: outcome.error }) }
}

/** The witnessed replacement: verified against the accepted pin, then installed as the store's pin, unchanged. */
function witnessRebootstrap(store: StorePaths, raw: string, operator: string, now: number): AcceptanceOutcome {
  const pinText = readPinText(store)
  if (pinText === undefined)
    return { exitCode: 2, output: { failure: 'pin_invalid', detail: `no pin at ${store.pinPath}: a witness replaces an accepted pin, so copy that pin there first` },
      error: `federation-verify: no accepted pin to replace at ${store.pinPath}` }
  const held = readPin(pinText)
  if (!held.ok) return { exitCode: 2, output: held, error: `federation-verify: unreadable pin: ${held.failure}: ${held.detail}` }
  const verified = verifyRebootstrapWitness({ accepted: held.pin, raw, now })
  if (!verified.ok) return { exitCode: 1, output: { command: 'rebootstrap', mode: 'witness', written: false, failure: verified.failure, detail: verified.detail },
    error: `federation-verify: refused ${verified.failure}: ${verified.detail}` }
  // a replacement of version n + 1 has n ancestors, so it cannot be the first pin of a state chain: the store records the bootstrap start and admits no content
  const state = withInstance(emptyTrustState(now), verified.pin.instanceId,
    { pinVersion: 1, seenStatements: [], rebootstrap: { at: new Date(now).toISOString(), operator, generation: 0,
      contentDigest: `${'0'.repeat(64)}`, pinVersion: 1 } }, now)
  // `rebootstrappedState` is the record an instance admitted by a rebootstrap carries; a witness admits no content, so it is the empty one above
  commitWrites([
    { path: store.pinPath, text: pinFileText(verified.pin), expected: pinText },
    { path: store.statePath, text: stateFileText(state), expected: readStateText(store) },
    { path: store.stateDigestPath, text: stateDigestFileText(state), expected: readStateDigestText(store) },
  ])
  return { exitCode: 0, output: { command: 'rebootstrap', mode: 'witness', written: true, operator, pinVersion: verified.pin.version,
    pinDigest: verified.pinDigest, witnessArtifactDigest: verified.artifactDigest, witnesses: verified.witnesses, stateDigest: stateDigest(state),
    admittedContent: false } }
}

/** The announcement rebootstrap: the current announcement becomes the accepted content, recorded as a rebootstrap and not an acceptance. */
function announcementRebootstrap(store: StorePaths, raw: string, operator: string, now: number): AcceptanceOutcome {
  const read = readStore(store)
  if (!read.ok) return { exitCode: 2, output: read, error: `federation-verify: unreadable pin: ${read.failure}: ${read.detail}` }
  const instance = instanceOf(read)
  const version = instance === undefined ? { ok: true as const } : checkPinVersion(instance, read.pin)
  if (!version.ok) return { exitCode: 1, output: { command: 'rebootstrap', mode: 'announcement', written: false, failure: version.failure, detail: version.detail },
    error: `federation-verify: refused ${version.failure}: ${version.detail}` }
  // the ordinary lifecycle decides who may publish, at which generation and whether the bytes carry the pin's scope; a refusal here is that refusal
  const evaluated = evaluateAnnouncement({ pin: read.pin, state: undefined, stateFailure: 'state_missing', raw, now })
  const announcement = evaluated.announcement
  if (announcement === undefined)
    return { exitCode: 1, output: { command: 'rebootstrap', mode: 'announcement', written: false, failure: evaluated.receipt.failure, detail: evaluated.receipt.detail },
      error: `federation-verify: refused ${evaluated.receipt.failure}: ${evaluated.receipt.detail}` }
  const key = read.pin.keys.find(candidate => candidate.keyId === evaluated.receipt.signer)
  if (key === undefined)
    return { exitCode: 1, output: { command: 'rebootstrap', mode: 'announcement', written: false, failure: 'untrusted_key', detail: `${announcement.keyId} is not a key of the accepted pin` },
      error: `federation-verify: refused untrusted_key: ${announcement.keyId} is not a key of the accepted pin` }
  const content = announcementContent(announcement)
  const admitted = rebootstrappedState({ operator, generation: announcement.generation,
    contentDigest: announcementContentDigest(announcement), keyId: key.keyId, epoch: 1, at: now, pinVersion: read.pin.version, content })
  const nextState = withInstance(read.state ?? emptyTrustState(now), read.pin.instanceId, admitted, now)
  commitWrites([
    { path: store.statePath, text: stateFileText(nextState), expected: readStateText(store) },
    { path: store.stateDigestPath, text: stateDigestFileText(nextState), expected: readStateDigestText(store) },
  ])
  return { exitCode: 0, output: { command: 'rebootstrap', mode: 'announcement', written: true, operator, pinVersion: read.pin.version,
    stateDigest: stateDigest(nextState), admitted: { generation: announcement.generation, keyId: key.keyId, epoch: 1,
      contentDigest: announcementContentDigest(announcement) } } }
}

/**
 * Runs one store transaction and turns its two failure modes into exit 2: a store another process holds (`store_locked`) and a write that found a
 * file changed under it (`file_changed`). Both leave every file as it was, so both are "no state was written".
 */
function locked(store: StorePaths, run: () => CommandResult): CommandResult {
  try { return withStoreLock(store.directory, run) } catch (error) {
    if (error instanceof StoreLockedError || error instanceof StoreWriteError)
      return { exitCode: 2, output: { failure: error instanceof StoreLockedError ? 'store_locked' : error.code, detail: error.message },
        error: `federation-verify: ${error.message}` }
    throw error
  }
}

/**
 * Runs one command and returns what it printed. Nothing is written to stdout or stderr here: the entry point does that, so a test can call a command
 * and inspect its result without capturing a stream. A usage error is exit 2 with no output.
 */
export function run(argv: readonly string[]): CommandResult {
  const [first, ...rest] = argv
  try {
    if (isTrustCommand(first)) {
      if (first === 'verify-proposal') return verifyProposalCommand(withPinDir(rest))
      if (first === 'trust-accept') return trustAcceptCommand(withPinDir(rest))
      return rebootstrapCommand(withPinDir(rest))
    }
    if (first === undefined) return { exitCode: 2, output: null, error: USAGE }
    return observe(argv)
  } catch (error) {
    if (error instanceof InvocationError) return { exitCode: 2, output: null, error: `${error.message}\n${USAGE}` }
    if (error instanceof InputError) return { exitCode: 2, output: null, error: `federation-verify: ${error.message}` }
    throw error
  }
}

/** Runs the CLI and returns its exit status. */
export function main(argv: readonly string[]): number {
  const result = run(argv)
  if (result.output !== null && result.output !== undefined) process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`)
  if (result.error !== undefined) process.stderr.write(`${result.error}\n`)
  return result.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
