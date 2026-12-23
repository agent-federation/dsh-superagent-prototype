/**
 * Git bundle header inspection and ref validation for the broker's data-only push path.
 *
 * The broker never runs Git against the Assignment directory and never trusts refs named by the
 * Worker. A bundle's header is parsed before any Git process sees it: the pack object count
 * bounds every stored object (including unreachable ones) before a single pack object is written,
 * and only granted `refs/heads/<branch>` refs may be imported. Tag refs, notes, remotes and
 * malformed headers are refused.
 */
import { readSync } from 'node:fs'

/** Largest bundle the broker accepts over the socket. */
export const MAX_BUNDLE_BYTES = 64 * 1024 * 1024
/** Largest header scan (bundle header lines plus the pack header) accepted before refusing. */
export const MAX_BUNDLE_HEADER_BYTES = 64 * 1024
/** Most prerequisite commits a bundle may name. */
export const MAX_BUNDLE_PREREQUISITES = 1024
/** Most objects a bundle pack (and the post-import reachable-new-object check) may contain. */
export const MAX_BUNDLE_OBJECTS = 200_000
/** Most refs a bundle may carry. */
export const MAX_BUNDLE_REFS = 32

export type BundleRefusalCode = 'bundle_invalid' | 'bundle_too_many_objects' | 'bundle_too_many_refs' | 'bundle_ref_not_granted'

/** A refused bundle, carrying the stable reason class used in the audit and the tool output. */
export class BundleRefusal extends Error {
  constructor(readonly code: BundleRefusalCode, message: string) {
    super(message)
    this.name = 'BundleRefusal'
  }
}

export interface BundleRef { oid: string; ref: string }

export interface BundleHeader {
  version: 2 | 3
  prerequisites: string[]
  refs: BundleRef[]
  packVersion: number
  objectCount: number
  /**
   * The shallow-boundary commits `git bundle create` appends after the pack (one 40-hex OID per line,
   * Git's own `shallow` file format), copied from the sending repository. Empty when the bundle has none.
   * They are carried so the receiving repository knows where the sender's history ends; the broker
   * validates them before Git sees the file.
   */
  shallow: string
}

/** Most shallow-boundary commits a bundle may carry. */
export const MAX_BUNDLE_SHALLOW = 1024

export interface BundleLimits {
  maxHeaderBytes?: number
  /** Most shallow-boundary commits the trailing list may carry. */
  maxShallow?: number
  maxPrerequisites?: number
  maxObjects?: number
  maxRefs?: number
}

const OID = /^[0-9a-f]{40}$/

/** True when `ref` is a syntactically valid `refs/heads/<branch>` branch ref (Git check-ref-format rules). */
export function isValidBranchRef(ref: string): boolean {
  if (!ref.startsWith('refs/heads/')) return false
  return isValidBranchName(ref.slice('refs/heads/'.length))
}

/** Git's `check-ref-format --branch` rules for a branch name (a conservative subset sufficient for our refs). */
export function isValidBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false
  if (name.startsWith('-') || name.endsWith('.') || name.endsWith('/') || name.endsWith('.lock') || name === '@') return false
  if (name.startsWith('/') || name.includes('//') || name.includes('..') || name.includes('@{')) return false
  // No control characters, space, or Git's forbidden characters.
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false
  return name.split('/').every(part => part.length > 0 && part !== '.' && part !== '..' && !part.endsWith('.lock'))
}

/**
 * Parses the textual bundle header and the following pack header. The caller supplies at most the first
 * `maxHeaderBytes` bytes; a header that does not end within them is refused.
 *
 * The shallow-boundary list `git bundle create` appends after the pack is a trailing field and is read
 * from the end of the file by {@link readTrailingShallow}; this function reports an empty one.
 */
export function parseBundleHeader(bytes: Uint8Array, limits: BundleLimits = {}): BundleHeader {
  const maxHeaderBytes = limits.maxHeaderBytes ?? MAX_BUNDLE_HEADER_BYTES
  const maxPrerequisites = limits.maxPrerequisites ?? MAX_BUNDLE_PREREQUISITES
  const maxObjects = limits.maxObjects ?? MAX_BUNDLE_OBJECTS
  const maxRefs = limits.maxRefs ?? MAX_BUNDLE_REFS
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.length > maxHeaderBytes) throw new BundleRefusal('bundle_invalid', 'The bundle header check received more bytes than its limit')

  let position = 0
  const nextLine = (): string | undefined => {
    const newline = view.indexOf(0x0a, position)
    if (newline === -1) return undefined
    const line = view.subarray(position, newline).toString('utf8')
    position = newline + 1
    return line
  }
  const first = nextLine()
  const match = first === undefined ? null : /^# v([23]) git bundle$/.exec(first)
  if (!match) throw new BundleRefusal('bundle_invalid', 'The bundle header is missing or names an unsupported bundle version')
  const version = Number(match[1]) as 2 | 3
  const prerequisites: string[] = []
  const refs: BundleRef[] = []
  for (;;) {
    if (position > maxHeaderBytes) throw new BundleRefusal('bundle_invalid', 'The bundle header exceeds its size limit')
    const line = nextLine()
    if (line === undefined) throw new BundleRefusal('bundle_invalid', 'The bundle header does not end within its size limit')
    if (line === '') break
    if (line.startsWith('@')) {
      // v3 capability lines. Only the SHA-1 object format is supported.
      if (line !== '@object-format=sha1') throw new BundleRefusal('bundle_invalid', `Unsupported bundle capability: ${line}`)
      continue
    }
    if (line.startsWith('-')) {
      const oid = line.slice(1).split(' ')[0] ?? ''
      if (!OID.test(oid)) throw new BundleRefusal('bundle_invalid', 'The bundle names a malformed prerequisite')
      if (prerequisites.length >= maxPrerequisites) throw new BundleRefusal('bundle_invalid', `The bundle names more than ${maxPrerequisites} prerequisites`)
      prerequisites.push(oid)
      continue
    }
    const space = line.indexOf(' ')
    const oid = space === -1 ? '' : line.slice(0, space)
    const ref = space === -1 ? '' : line.slice(space + 1)
    if (!OID.test(oid) || !ref.startsWith('refs/')) throw new BundleRefusal('bundle_invalid', 'The bundle names a malformed ref line')
    if (refs.length >= maxRefs) throw new BundleRefusal('bundle_too_many_refs', `The bundle names more than ${maxRefs} refs`)
    if (refs.some(item => item.ref === ref)) throw new BundleRefusal('bundle_invalid', `The bundle names ${ref} twice`)
    refs.push({ oid, ref })
  }
  if (position + 12 > view.length) throw new BundleRefusal('bundle_invalid', 'The bundle pack header is truncated')
  if (view.subarray(position, position + 4).toString('latin1') !== 'PACK') throw new BundleRefusal('bundle_invalid', 'The bundle does not contain a pack header')
  const packVersion = view.readUInt32BE(position + 4)
  if (packVersion !== 2 && packVersion !== 3) throw new BundleRefusal('bundle_invalid', `Unsupported pack version ${packVersion}`)
  const objectCount = view.readUInt32BE(position + 8)
  if (objectCount > maxObjects) throw new BundleRefusal('bundle_too_many_objects', `The bundle pack holds ${objectCount} objects, more than the limit of ${maxObjects}`)
  return { version, prerequisites, refs, packVersion, objectCount, shallow: '' }
}

/** Bytes of a boundary entry: a 40-hex commit and the newline Git writes after it. */
const SHALLOW_LINE_BYTES = 41

/**
 * Reads the shallow-boundary list `git bundle create` appends after the pack and its checksum: one 40-hex
 * commit per line, written for a sending repository that is itself shallow. The list is a trailing field,
 * so it is read from the end of the file and never from the header window: a bundle larger than that
 * window still carries one. Bytes that are not part of a boundary entry end the list, so a bundle whose
 * end is pack data reports no boundaries and its import alone decides.
 *
 * @param fd An open descriptor for the bundle, with the file's real size in `size`.
 * @returns the boundary commits in the order Git wrote them; empty when the bundle ends in pack data.
 */
export function readTrailingShallow(fd: number, size: number, limits: BundleLimits = {}): string {
  const maxEntries = limits.maxShallow ?? MAX_BUNDLE_SHALLOW
  // One window holds the whole list plus one byte, so a bundle is never scanned twice.
  const window = Math.min(size, maxEntries * SHALLOW_LINE_BYTES + SHALLOW_LINE_BYTES)
  if (window < SHALLOW_LINE_BYTES) return ''
  const tail = Buffer.alloc(window)
  const read = readSync(fd, tail, 0, window, size - window)
  let end = read
  if (end > 0 && tail[end - 1] === 0x0a) end--
  const boundaries: string[] = []
  while (end - SHALLOW_LINE_BYTES + 1 >= 0 && boundaries.length < maxEntries) {
    const start = end - SHALLOW_LINE_BYTES + 1
    const oid = tail.subarray(start, start + 40).toString('latin1')
    if (tail[start + 40] !== 0x0a || !OID.test(oid)) break
    boundaries.push(oid)
    end = start - 1
  }
  return boundaries.reverse().join('\n')
}

export interface RefGrant {
  /** Explicit allowed push refs (`refs/heads/...`); when present a ref must be one of them. */
  allowedRefs?: readonly string[]
  /** Fallback allowed branch prefix, e.g. `agent/`, when `allowedRefs` is absent. */
  branchPrefix?: string
  /** Base branch whose tip may be fetched but never pushed to. */
  baseRef?: string
}

/** True when a Worker may import/push `ref` under the Assignment's grant. */
export function isGrantedPushRef(ref: string, grant: RefGrant): boolean {
  if (!isValidBranchRef(ref)) return false
  const branch = ref.slice('refs/heads/'.length)
  if (grant.baseRef !== undefined && branch === grant.baseRef) return false
  if (grant.allowedRefs !== undefined) return grant.allowedRefs.includes(ref)
  const prefix = grant.branchPrefix ?? ''
  if (prefix.length > 0) return branch.startsWith(prefix) && branch.length > prefix.length
  return true
}

/**
 * Validates every ref of a bundle against the grant and returns the ref mappings to import.
 * Only grant-allowed `refs/heads/<branch>` refs are accepted; tags and all other refs are refused.
 */
export function validateBundleRefs(header: BundleHeader, grant: RefGrant): { source: string; destination: string; branch: string }[] {
  if (header.refs.length === 0) throw new BundleRefusal('bundle_invalid', 'The bundle names no refs')
  return header.refs.map(({ ref }) => {
    if (!isGrantedPushRef(ref, grant)) throw new BundleRefusal('bundle_ref_not_granted', `The bundle ref ${ref} is not granted to this Assignment`)
    const branch = ref.slice('refs/heads/'.length)
    return { source: ref, destination: `refs/heads/${branch}`, branch }
  })
}
