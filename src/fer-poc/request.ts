/**
 * Build the exact `fer.mvp/0` request bytes for the Stage A PoC and digest them.
 *
 * `requestDigest` covers the exact UTF-8 bytes of the execute line, excluding one terminating LF.
 * There is deliberately no JSON canonicalization: whitespace, key order and escape spelling are
 * part of the input, so the sender and the validator must hash the bytes, never a parsed object.
 */
import { createHash } from 'node:crypto'
import type { Digest } from './contracts.ts'
import { MvpRequestSchema, type MvpRequest } from './contracts.ts'

const encoder = new TextEncoder()

/** The synthetic input every Stage A run uses; content, not a credential. */
export const STAGE_A_INPUT_TEXT = 'hello\n'
export const STAGE_A_INPUT_BASE64 = Buffer.from(STAGE_A_INPUT_TEXT, 'utf8').toString('base64')

const sha256 = (bytes: Uint8Array): Digest =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`

/** The exact bytes covered by `requestDigest`: one trailing LF is excluded, any other byte stays. */
export function requestLineBytes(frame: Uint8Array): Uint8Array {
  return frame.length > 0 && frame[frame.length - 1] === 0x0a ? frame.subarray(0, frame.length - 1) : frame
}

/** SHA-256 over the exact request-line bytes. */
export function requestDigestOf(frame: Uint8Array): Digest {
  return sha256(requestLineBytes(frame))
}

export function sha256Digest(bytes: Uint8Array): Digest {
  return sha256(bytes)
}

export interface StageARequestOptions {
  executionId: string
  taskId: string
  /** Placement hint; the fake provider ignores it beyond recording it. */
  slug?: string
  command?: string
  cwd?: string
  expectedOutputPaths?: string[]
}

/**
 * The one bounded synthetic request Stage A sends. Every value is fixed so a run is
 * reproducible byte for byte; `executionId`/`taskId` are the only inputs a caller may choose.
 */
export function stageARequestObject(options: StageARequestOptions): MvpRequest {
  const inputText = encoder.encode(STAGE_A_INPUT_TEXT)
  return {
    mvpVersion: 'fer.mvp/0',
    kind: 'execute',
    request: {
      ferVersion: '0.1',
      executionId: options.executionId,
      taskId: options.taskId,
      policyVersion: 'fer-mvp-0',
      inputs: [{
        id: 'input:hello',
        path: '/sandbox/fer/input.txt',
        digest: sha256(inputText),
        bytes: inputText.length,
        mediaType: 'text/plain',
      }],
      command: options.command ?? 'cat /sandbox/fer/input.txt',
      cwd: options.cwd ?? '/sandbox/fer',
      limits: { ttlSeconds: 300, commandTimeoutSeconds: 60, maxOutputBytes: 65_536 },
      egress: { mode: 'deny_all' },
      placement: { slug: options.slug ?? 'fake/2x4' },
      expectedOutput: { paths: options.expectedOutputPaths ?? ['/sandbox/fer/out.txt'] },
    },
    experiment: { profile: 'synthetic-public-v1', provider: 'fake' },
    inputData: [{ id: 'input:hello', encoding: 'base64', data: STAGE_A_INPUT_BASE64 }],
  }
}

export interface EncodedStageARequest {
  /** The parsed request object, as the sender built it. */
  request: MvpRequest
  /** The exact line bytes sent to the runtime, without the NDJSON LF. */
  lineBytes: Uint8Array
  /** The exact bytes written to stdin: `lineBytes` plus one LF. */
  frameBytes: Uint8Array
  /** SHA-256 over `lineBytes`. */
  requestDigest: Digest
}

/**
 * Serialize once and digest exactly those bytes. `JSON.stringify` is deterministic for this
 * object because the builder fixes key order; a caller must not re-serialize before sending.
 */
export function encodeStageARequest(options: StageARequestOptions): EncodedStageARequest {
  const request = MvpRequestSchema.parse(stageARequestObject(options))
  const line = JSON.stringify(request)
  const lineBytes = encoder.encode(line)
  const frameBytes = new Uint8Array(lineBytes.length + 1)
  frameBytes.set(lineBytes)
  frameBytes[lineBytes.length] = 0x0a
  return { request, lineBytes, frameBytes, requestDigest: sha256(lineBytes) }
}
