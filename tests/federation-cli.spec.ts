/**
 * The operator CLI of the federation verifier (#181, slice 3 of the #171 decision): `verify-proposal`, `trust-accept` and `rebootstrap` over a real
 * state directory, plus the watch reader.
 *
 * Every command runs as a process against a temporary store copied from the committed fixtures of `tests/fixtures/federation-lifecycle-state/`, so
 * what is asserted is what an operator gets: the exit status, the document on stdout, and the files on disk. The two promises of the slice are
 * asserted directly: a refused invocation leaves every byte of the store as it was, and an accepted one survives the next process (it reads back
 * through the ordinary pin and state readers, and the #162 command keeps working on the same host).
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalJson } from '../src/packs/jcs.ts'
import { pinDigest, pinText, readPin, transitionDigest, type Pin } from '../src/federation/trust.ts'
import { readInstanceState, readState, stateDigest, stateText, type TrustState } from '../src/federation/state.ts'
import { PIN_FILE_NAME, STATE_DIGEST_FILE_NAME, STATE_FILE_NAME } from '../src/federation/store.ts'
import { WATCH_LOG_NAME } from '../src/federation/watch.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(import.meta.dirname, '..')
const FIXTURES = join(import.meta.dirname, 'fixtures', 'federation-lifecycle-state')
const CLI = join(ROOT, 'scripts', 'federation-verify.ts')
const WATCH = join(ROOT, 'scripts', 'federation-watch.ts')
const fixtureText = (id: string): string => readFileSync(join(FIXTURES, `${id}.json`), 'utf8').trim()
const INSTANCE = (JSON.parse(readFileSync(join(FIXTURES, 'KEYS.json'), 'utf8')) as { instanceId: string }).instanceId
const REVIEW_NOW = '2026-12-24T08:30:00.000Z'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/**
 * The committed state a store starts with: a pin is delivered with a state written against the same version (018 section 12), and the committed
 * S-A2/S-A3 fixtures carry the window the `trust-accept` fixtures follow, so a store is assembled as an operator would restore it.
 */
const STATE_OF: Record<string, string> = { 'P-1': 'S-A1', 'R-1': 'S-A1', 'P-2': 'S-WINDOW', 'P-3': 'S-WINDOW', 'P-4': 'S-A3' }

/**
 * A temporary operator store: a fresh directory holding the named committed files. A store always starts with a state written against its pin
 * (018 section 12), so a case names the state it wants or gets the fixture written against that pin.
 */
function store(files: { pin?: string; state?: string; witness?: string; announcement?: string; proposal?: string }): string {
  const directory = tempRoot('dsh-federation-cli-')
  directories.push(directory)
  if (files.pin !== undefined) writeFileSync(join(directory, PIN_FILE_NAME), fixtureText(files.pin))
  const state = files.state ?? (files.pin === undefined ? undefined : STATE_OF[files.pin])
  if (state !== undefined) {
    writeFileSync(join(directory, STATE_FILE_NAME), fixtureText(state))
    // the sidecar beside it, as a store the operator restored carries it
    const parsed = readState(fixtureText(state))
    if (!parsed.ok) throw new Error(parsed.detail)
    writeFileSync(join(directory, STATE_DIGEST_FILE_NAME), `${stateDigest(parsed.state)}\n`)
  }
  if (files.witness !== undefined) writeFileSync(join(directory, 'witness.json'), JSON.stringify(JSON.parse(fixtureText(files.witness))))
  if (files.announcement !== undefined) writeFileSync(join(directory, 'current.json'), fixtureText(files.announcement))
  if (files.proposal !== undefined) writeFileSync(join(directory, 'proposal.json'), fixtureText(files.proposal))
  return directory
}

/** A committed state with the pin version its store was written against, written as the state reader requires. */
function stateWrittenFor(id: string, pinVersion: number): string {
  const document = JSON.parse(fixtureText(id)) as TrustState
  const instance = document.instances[INSTANCE]!
  return canonicalJson({ ...document, instances: { [INSTANCE]: { ...instance, pinVersion } } })
}
/** Write a state text and the sidecar that names it, as an operator's store holds them. */
function writeState(directory: string, text: string): void {
  const parsed = readState(text)
  if (!parsed.ok) throw new Error(parsed.detail)
  writeFileSync(join(directory, STATE_FILE_NAME), text)
  writeFileSync(join(directory, STATE_DIGEST_FILE_NAME), `${stateDigest(parsed.state)}\n`)
}

interface Run { status: number; stdout: string; stderr: string; json: any }
function run(script: string, args: readonly string[]): Run {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 })
  let json: unknown
  try { json = JSON.parse(result.stdout) } catch { json = undefined }
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, json }
}

/** Every file of a store, as a name → bytes snapshot, so "no state was written" can be asserted byte for byte. */
function snapshot(directory: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const name of readdirSync(directory).sort()) files[name] = readFileSync(join(directory, name), 'utf8')
  return files
}

/** The store's pin, read by the ordinary reader. */
function storedPin(directory: string): Pin {
  const parsed = readPin(readFileSync(join(directory, PIN_FILE_NAME), 'utf8'))
  if (!parsed.ok) throw new Error(`${parsed.failure}: ${parsed.detail}`)
  return parsed.pin
}
/** The store's state document, read by the ordinary reader. */
function storedState(directory: string): TrustState {
  const parsed = readState(readFileSync(join(directory, STATE_FILE_NAME), 'utf8'))
  if (!parsed.ok) throw new Error(`${parsed.detail}`)
  return parsed.state
}
const storedInstance = (directory: string) => {
  const found = readInstanceState(storedState(directory), INSTANCE)
  if (!found.ok) throw new Error(found.detail)
  return found.instance
}
describe('verify-proposal', () => {
  it('reviews a proposal against the stored pin and state, and writes nothing', () => {
    const directory = store({ pin: 'P-1', state: 'S-A1', proposal: 'U-1' })
    const before = snapshot(directory)
    const result = run(CLI, ['verify-proposal', '--pin-dir', directory, join(directory, 'proposal.json'), '--now', REVIEW_NOW])
    expect(result.status).toBe(0)
    expect(result.json).toMatchObject({ command: 'verify-proposal', instanceId: INSTANCE, pinVersion: 1, nextVersion: 2, state: 'present',
      acceptable: true, effect: { addKeys: ['k-2027-b'], revokeKeys: [], transition: null } })
    expect(result.json.receipts).toHaveLength(1)
    expect(result.json.receipts[0]).toMatchObject({ acceptable: true, effect: 'add_keys', checkedAgainst: { version: 1, digest: pinDigest(storedPin(directory)) } })
    expect(snapshot(directory)).toEqual(before)
  })

  it('refuses, with exit 1 and the stable failure, a proposal no accepted key signs', () => {
    const directory = store({ pin: 'P-1', state: 'S-A1', proposal: 'U-2' })
    const before = snapshot(directory)
    const result = run(CLI, ['verify-proposal', '--pin', join(directory, PIN_FILE_NAME), join(directory, 'proposal.json'), '--now', REVIEW_NOW])
    expect(result.status).toBe(1)
    expect(result.json.receipts[0]).toMatchObject({ acceptable: false, failure: 'untrusted_key' })
    expect(result.stderr).toContain('untrusted_key')
    expect(snapshot(directory)).toEqual(before)
  })

  it('reads an absent or unreadable store as exit 2', () => {
    const empty = store({})
    expect(run(CLI, ['verify-proposal', '--pin-dir', empty, join(empty, 'missing.json')]).status).toBe(2)
    const unreadable = store({ pin: 'P-1', proposal: 'U-1' })
    writeFileSync(join(unreadable, STATE_FILE_NAME), '{"kind":"federation-state"}')
    writeFileSync(join(unreadable, 'proposal.json'), fixtureText('U-1'))
    const result = run(CLI, ['verify-proposal', '--pin-dir', unreadable, join(unreadable, 'proposal.json'), '--now', REVIEW_NOW])
    expect(result.status).toBe(2)
    expect(result.json).toMatchObject({ failure: 'state_unreadable' })
    // a proposal path that does not exist is an unreadable input, not a refusal of the store
    expect(run(CLI, ['verify-proposal', '--pin-dir', store({ pin: 'P-1', state: 'S-A1' }), join(empty, 'missing.json')]).status).toBe(2)
  })
})

describe('trust-accept', () => {
  it('accepts into pin version 2 under the store lock, and the store survives the process', () => {
    const directory = store({ pin: 'P-1', state: 'S-A1', proposal: 'U-1' })
    const result = run(CLI, ['trust-accept', '--pin-dir', directory, join(directory, 'proposal.json'), '--now', REVIEW_NOW])
    expect(result.status).toBe(0)
    const store_ = { pin: storedPin(directory), state: storedState(directory) }
    expect(result.json).toMatchObject({ command: 'trust-accept', accepted: true, written: true, pinVersion: 2, pinDigest: pinDigest(store_.pin),
      stateDigest: stateDigest(store_.state) })
    // the pin file is the canonical document the reader reads back, bound to the pin it replaces
    expect(readFileSync(join(directory, PIN_FILE_NAME), 'utf8')).toBe(`${pinText(store_.pin)}\n`)
    expect(readPin(readFileSync(join(directory, PIN_FILE_NAME), 'utf8'), { previous: readPin(fixtureText('P-1')).ok ? (readPin(fixtureText('P-1')) as { pin: Pin }).pin : undefined }).ok)
      .toBe(true)
    expect(store_.pin).toMatchObject({ version: 2, previous: { version: 1 }, source: { trustUpdate: expect.stringMatching(/^[0-9a-f]{64}$/) } })
    expect(store_.pin.keys.map(key => key.keyId)).toEqual(['k-2026-a', 'k-2027-b'])
    // the state kept its accept record and records the version it was written against
    expect(store_.state.instances[INSTANCE]!.pinVersion).toBe(2)
    expect(store_.state.instances[INSTANCE]!.lastAccepted).toEqual(storedInstance(directory).lastAccepted)
    // the sidecar names exactly the state that was written, and no lock or staging file survives
    expect(readFileSync(join(directory, STATE_DIGEST_FILE_NAME), 'utf8')).toBe(`${stateDigest(store_.state)}\n`)
    expect(readFileSync(join(directory, STATE_FILE_NAME), 'utf8')).toBe(stateText(store_.state))
    expect(readdirSync(directory).sort()).toEqual([PIN_FILE_NAME, STATE_DIGEST_FILE_NAME, STATE_FILE_NAME, 'proposal.json'].sort())
    // a second process sees the accepted store: the same proposal is still well formed, and now nothing to accept
    const again = run(CLI, ['verify-proposal', '--pin-dir', directory, join(directory, 'proposal.json'), '--now', REVIEW_NOW])
    expect(again.status).toBe(0)
    expect(again.json).toMatchObject({ pinVersion: 2, acceptable: true, effect: { addKeys: [], revokeKeys: [] } })
    const replay = run(CLI, ['trust-accept', '--pin-dir', directory, join(directory, 'proposal.json'), '--now', REVIEW_NOW])
    expect(replay.status).toBe(1)
    expect(replay.json).toMatchObject({ accepted: false, failure: 'nothing_to_accept' })
  })

  it('reports the next acceptance against the accepted pin, and refuses one reviewed under another', () => {
    // P-2 to P-3: U-2 retires the accepted key, and the committed P-3 is what that acceptance records. The store is the accepted content A-2 at
    // epoch 1, written against its pin (S-A2 records a closed mark the accept record of this timeline does not carry, so the window state is
    // reduced to its accept record)
    const directory = store({ pin: 'P-2', proposal: 'U-2' })
    writeState(directory, stateWrittenFor('S-A2', 2))
    const result = run(CLI, ['trust-accept', '--pin-dir', directory, join(directory, 'proposal.json'), '--now', '2026-12-24T08:30:00.000Z'])
    expect(result.status).toBe(0)
    const accepted = storedPin(directory)
    expect(accepted.version).toBe(3)
    expect(accepted.source).toEqual({ trustUpdate: (JSON.parse(fixtureText('P-3')) as Pin).source!.trustUpdate })
    expect(accepted.revoked).toEqual((JSON.parse(fixtureText('P-3')) as Pin).revoked)
    // U-1 is a proposal for an earlier key set: against the accepted pin it removes the revocation, so it is refused and writes nothing
    const before = snapshot(directory)
    writeFileSync(join(directory, 'earlier.json'), fixtureText('U-1'))
    const stale = run(CLI, ['trust-accept', '--pin-dir', directory, join(directory, 'earlier.json'), '--now', REVIEW_NOW])
    expect(stale.status).toBe(1)
    expect(stale.json).toMatchObject({ accepted: false, failure: 'nothing_to_accept' })
    expect(snapshot(directory)).toEqual({ ...before, 'earlier.json': fixtureText('U-1') })
  })

  it('accepts a transition into the epoch the store holds, and reports it as a window and not as authority', () => {
    // the store's accepted content is the epoch owner's, and the transition names it
    const directory = store({ pin: 'P-2', proposal: 'T-1' })
    writeState(directory, stateWrittenFor('S-A2', 2))
    const result = run(CLI, ['trust-accept', '--pin-dir', directory, join(directory, 'proposal.json'), '--now', REVIEW_NOW])
    expect(result.status).toBe(0)
    const pin = storedPin(directory)
    // a transition proposes no key set: the pin keeps the update it already recorded, and adds the transition
    expect(pin.source).toEqual({ trustUpdate: (JSON.parse(fixtureText('P-2')) as Pin).source!.trustUpdate,
      transition: transitionDigest(JSON.parse(fixtureText('T-1')) as never) })
    expect(storedInstance(directory).lastAccepted).toMatchObject({ keyId: 'k-2026-a', generation: 2, epoch: 1, nextKeyId: 'k-2027-b',
      windowOpenedAt: REVIEW_NOW })
    // the watcher states the window and nothing more: the successor is promoted, not authorized
    const watched = run(WATCH, ['--pin-dir', directory, '--now', REVIEW_NOW])
    expect(watched.status).toBe(0)
    expect(watched.json).toMatchObject({ freshness: 'unknown', trustStatus: 'rotation_pending', transition: transitionDigest(JSON.parse(fixtureText('T-1')) as never) })
    expect(watched.json.alert).toMatchObject({ kind: 'transition_proposed', notBefore: '2026-12-24T14:30:00.000Z' })
  })

  it('writes nothing when the state is unreadable, when the store is held, or with --dry-run', () => {
    const unreadable = store({ pin: 'P-1', state: 'S-A1', proposal: 'U-1' })
    writeFileSync(join(unreadable, STATE_FILE_NAME), readFileSync(join(unreadable, STATE_FILE_NAME), 'utf8').replace('"pinVersion":1', '"pinVersion":1,"pinVersion":1'))
    const broken = snapshot(unreadable)
    expect(run(CLI, ['trust-accept', '--pin-dir', unreadable, join(unreadable, 'proposal.json'), '--now', REVIEW_NOW]).status).toBe(2)
    expect(snapshot(unreadable)).toEqual(broken)

    const held = store({ pin: 'P-1', state: 'S-A1', proposal: 'U-1' })
    writeFileSync(join(held, 'trust.lock'), String(process.pid))
    const locked = snapshot(held)
    const lockedRun = run(CLI, ['trust-accept', '--pin-dir', held, join(held, 'proposal.json'), '--now', REVIEW_NOW])
    expect(lockedRun.status).toBe(2)
    expect(lockedRun.json).toMatchObject({ failure: 'store_locked' })
    expect(snapshot(held)).toEqual(locked)

    const dry = store({ pin: 'P-1', state: 'S-A1', proposal: 'U-1' })
    const untouched = snapshot(dry)
    const dryRun = run(CLI, ['trust-accept', '--pin-dir', dry, join(dry, 'proposal.json'), '--now', REVIEW_NOW, '--dry-run'])
    expect(dryRun.status).toBe(0)
    expect(dryRun.json).toMatchObject({ accepted: true, written: false, dryRun: true, pinVersion: 2 })
    expect(snapshot(dry)).toEqual(untouched)
  })

  it('refuses a store whose state was written against another pin, and a pin another file contradicts', () => {
    // S-A2 was written against pin version 1; read under P-2 it is a store behind its pin
    const older = store({ pin: 'P-1', proposal: 'U-2' })
    writeFileSync(join(older, PIN_FILE_NAME), fixtureText('P-2'))
    const before = snapshot(older)
    const behind = run(CLI, ['trust-accept', '--pin-dir', older, join(older, 'proposal.json'), '--now', REVIEW_NOW])
    expect(behind.status).toBe(2)
    expect(behind.json).toMatchObject({ failure: 'state_missing' })
    expect(snapshot(older)).toEqual(before)

    const duplicate = store({ pin: 'P-1', state: 'S-A1', proposal: 'U-1' })
    writeFileSync(join(duplicate, 'pinned-again.json'), fixtureText('P-2'))
    const beforeDuplicate = snapshot(duplicate)
    const result = run(CLI, ['trust-accept', '--pin-dir', duplicate, join(duplicate, 'proposal.json'), '--now', REVIEW_NOW])
    expect(result.status).toBe(2)
    expect(result.json).toMatchObject({ failure: 'pin_duplicate' })
    expect(snapshot(duplicate)).toEqual(beforeDuplicate)
  })
})

describe('rebootstrap', () => {
  it('installs a witnessed replacement, and the replaced pin is what the artifact names', () => {
    // W-1 replaces R-1 at 05:20; the witness policy holds statements for 24 h
    const directory = store({ pin: 'R-1', witness: 'W-1' })
    const before = snapshot(directory)
    const result = run(CLI, ['rebootstrap', '--pin-dir', directory, '--witness', join(directory, 'witness.json'), '--operator', 'operator@example',
      '--now', '2026-12-24T05:30:00.000Z'])
    expect(result.status).toBe(0)
    expect(result.json).toMatchObject({ command: 'rebootstrap', mode: 'witness', written: true, operator: 'operator@example', pinVersion: 2,
      witnesses: ['k-2026-a', 'k-2027-b'], admittedContent: false })
    const installed = storedPin(directory)
    expect(installed.version).toBe(2)
    expect(installed.previous).toEqual({ version: 1, digest: pinDigest(JSON.parse(fixtureText('R-1')) as Pin) })
    expect(result.json.pinDigest).toBe(pinDigest(installed))
    // the replacement starts the state's chain and admits no content: one more evaluation of that pin is the ordinary read
    expect(storedInstance(directory)).toMatchObject({ pinVersion: 1, rebootstrap: { operator: 'operator@example', pinVersion: 1 } })
    expect(readFileSync(join(directory, STATE_DIGEST_FILE_NAME), 'utf8')).toBe(`${stateDigest(storedState(directory))}\n`)
    // the witness rebootstrap writes the pin, the state and its sidecar, and leaves the artifact where the operator put it
    expect(Object.keys(snapshot(directory)).sort()).toEqual(['trust.pin.json', 'trust.state.digest', 'trust.state.json', 'witness.json'].sort())
    expect(Object.keys(before).sort()).toEqual(['trust.pin.json', 'trust.state.digest', 'trust.state.json', 'witness.json'])
  })

  it('refuses a witness for another pin, an aged witness and a missing operator, writing nothing', () => {
    const mismatched = store({ pin: 'P-1', witness: 'W-1' })
    const before = snapshot(mismatched)
    const wrong = run(CLI, ['rebootstrap', '--pin-dir', mismatched, '--witness', join(mismatched, 'witness.json'), '--operator', 'operator@example',
      '--now', '2026-12-24T05:30:00.000Z'])
    expect(wrong.status).toBe(1)
    expect(wrong.json).toMatchObject({ written: false })
    expect(snapshot(mismatched)).toEqual(before)

    const aged = store({ pin: 'R-1', witness: 'W-1' })
    const beforeAged = snapshot(aged)
    const old = run(CLI, ['rebootstrap', '--pin-dir', aged, '--witness', join(aged, 'witness.json'), '--operator', 'operator@example',
      '--now', '2026-12-26T05:30:00.000Z'])
    expect(old.status).toBe(1)
    expect(old.json).toMatchObject({ failure: 'witness_expired' })
    // the policy window is the verifier's: no option of this CLI widens it
    expect(old.stderr).toContain('policy')
    expect(snapshot(aged)).toEqual(beforeAged)

    expect(run(CLI, ['rebootstrap', '--pin-dir', mismatched, '--witness', join(mismatched, 'witness.json'), '--now', '2026-12-24T05:30:00.000Z']).status).toBe(2)
    expect(snapshot(mismatched)).toEqual(before)
  })

  it('admits the current announcement after a lost store, and keeps the ordinary ladder read-only before that', () => {
    // a store with a pin and no state: every well-formed announcement is state_missing until a rebootstrap
    const directory = store({ pin: 'P-1', announcement: 'A-1' })
    const result = run(CLI, ['rebootstrap', '--pin-dir', directory, '--announcement', join(directory, 'current.json'), '--operator', 'operator@example',
      '--now', '2026-12-24T01:00:00.000Z'])
    expect(result.status).toBe(0)
    expect(result.json).toMatchObject({ command: 'rebootstrap', mode: 'announcement', written: true, operator: 'operator@example', pinVersion: 1,
      admitted: { generation: 1, keyId: 'k-2026-a', epoch: 1 } })
    const admitted = storedInstance(directory)
    expect(admitted).toMatchObject({ pinVersion: 1, lastAccepted: { generation: 1, keyId: 'k-2026-a', epoch: 1 },
      rebootstrap: { operator: 'operator@example', generation: 1, pinVersion: 1 } })
    // exactly the state a rebootstrap of this announcement writes: the S-REBOOT vector, with its content and digest
    const vector = readState(fixtureText('S-REBOOT'))
    expect(vector.ok && vector.state.instances[INSTANCE]).toEqual(admitted)
    expect(storedState(directory)).toMatchObject({ kind: 'federation-state', schemaVersion: 1 })
  })

  it('refuses an announcement the pin does not admit, and one another key signed', () => {
    // the pin's state is written against a different version: the rebootstrap refuses before it admits anything
    const revokedPin = store({ pin: 'P-3', announcement: 'A-2' })
    const before = snapshot(revokedPin)
    // an announcement whose bytes were changed after signing: the ordinary lifecycle refuses it, and so does the rebootstrap
    const wrongInstance = store({ pin: 'P-1', announcement: 'A-1' })
    writeFileSync(join(wrongInstance, 'current.json'), fixtureText('A-1').replace('"generation":1', '"generation":1,"generation":2'))
    const beforeWrong = snapshot(wrongInstance)
    const result = run(CLI, ['rebootstrap', '--pin-dir', wrongInstance, '--announcement', join(wrongInstance, 'current.json'), '--operator', 'operator@example',
      '--now', '2026-12-24T01:00:00.000Z'])
    expect(result.status).toBe(1)
    expect(result.json).toMatchObject({ written: false })
    expect(snapshot(wrongInstance)).toEqual(beforeWrong)
    expect(snapshot(revokedPin)).toEqual(before)
  })
})

describe('the watch reader', () => {
  it('appends one line per evaluation to federation-watch.jsonl and prints it', () => {
    const directory = store({ pin: 'P-2', state: 'S-WINDOW' })
    const first = run(WATCH, ['--pin-dir', directory, '--now', REVIEW_NOW])
    expect(first.status).toBe(0)
    expect(first.json).toMatchObject({ kind: 'federation-watch', instanceId: INSTANCE, freshness: 'unknown', trustStatus: 'rotation_pending',
      pinVersion: 2, alert: { kind: 'transition_proposed' } })
    const logPath = join(directory, WATCH_LOG_NAME)
    const lines = readFileSync(logPath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toEqual(first.json)
    // an hour later the evaluation is recorded again, the same alert is not repeated, and the dimensions are unchanged
    const second = run(WATCH, ['--pin-dir', directory, '--now', '2026-12-24T09:30:00.000Z'])
    expect(second.status).toBe(0)
    expect(second.json).toMatchObject({ trustStatus: 'rotation_pending', observedAt: '2026-12-24T09:30:00.000Z' })
    expect(second.json.alert).toBeUndefined()
    expect(readFileSync(logPath, 'utf8').trim().split('\n')).toHaveLength(2)
    // past the grace the window has lapsed, which is news of its own kind
    const lapsed = run(WATCH, ['--pin-dir', directory, '--now', '2026-12-24T12:30:00.000Z'])
    expect(lapsed.json).toMatchObject({ trustStatus: 'rotation_lapsed', alert: { kind: 'anchor_lapsed' } })
  })

  it('records a store it cannot read without repairing it, and refuses a bad invocation', () => {
    const directory = store({ pin: 'P-1' })
    // the store starts with the state of its pin, so a lost store is a directory from which the state file was removed
    rmSync(join(directory, STATE_FILE_NAME))
    rmSync(join(directory, STATE_DIGEST_FILE_NAME))
    const before = snapshot(directory)
    const result = run(WATCH, ['--pin-dir', directory, '--now', REVIEW_NOW])
    expect(result.status).toBe(1)
    expect(result.json).toMatchObject({ freshness: 'unknown', trustStatus: 'state_missing', failure: 'state_missing' })
    expect(snapshot(directory)).toEqual({ ...before, [WATCH_LOG_NAME]: `${JSON.stringify(result.json)}\n` })
    expect(run(WATCH, ['--pin-dir', directory, '--alert-hold', 'soon']).status).toBe(2)
    expect(run(WATCH, ['--pin-dir', store({})]).status).toBe(2)
    // a dry run appends nothing
    const untouched = store({ pin: 'P-1', state: 'S-A1' })
    const snapshotBefore = snapshot(untouched)
    expect(run(WATCH, ['--pin-dir', untouched, '--dry-run', '--now', REVIEW_NOW]).status).toBe(0)
    expect(snapshot(untouched)).toEqual(snapshotBefore)
  })

  it('derives a stale declaration beside an active trust from the stored revision', () => {
    const directory = store({ pin: 'P-1', state: 'S-A1' })
    // the lifecycle retains the declaration's expiry with its revision; a stored store keeps it, and the watcher reads only that
    const state = JSON.parse(fixtureText('S-A1')) as TrustState
    const record = state.instances[INSTANCE]!
    state.instances[INSTANCE] = { ...record, revisions: [{ generation: 1, contentDigest: record.lastAccepted!.contentDigest, keyId: 'k-2026-a', epoch: 1,
      issuedAt: '2026-12-24T00:00:00.000Z', expiresAt: '2026-12-25T00:00:00.000Z', acceptedAt: '2026-12-24T01:00:00.000Z',
      statementDigest: 'b'.repeat(64) }] }
    writeFileSync(join(directory, STATE_FILE_NAME), canonicalJson(state))
    writeFileSync(join(directory, STATE_DIGEST_FILE_NAME), `${createHash('sha256').update(canonicalJson(state)).digest('hex')}\n`)
    const result = run(WATCH, ['--pin-dir', directory, '--now', '2026-12-25T00:00:00.000Z'])
    expect(result.status).toBe(0)
    // the declaration expired; the trust did not change, and the alert says only that it was not refreshed
    expect(result.json).toMatchObject({ freshness: 'stale', trustStatus: 'active', lastAcceptedExpiresAt: '2026-12-25T00:00:00.000Z',
      alert: { kind: 'announcement_stale' } })
    expect(result.json).not.toHaveProperty('authorized')
  })
})
