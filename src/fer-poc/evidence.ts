/**
 * Raw Stage A evidence bundle: exact bytes, artifact bytes and an integrity manifest.
 *
 * The bundle is untrusted input to the validator; `manifest.json` detects accidental or partial
 * modification inside it, and is not a root of trust. The trusted `PocTicket` lives in the host
 * store outside this directory.
 *
 * Loading is fail-closed and bounded:
 * - every file is opened with `O_NOFOLLOW` and read through that descriptor, so a path swapped to
 *   a symlink between a check and the read fails at `open` instead of escaping;
 * - the opened file's real path must stay inside the bundle's real path;
 * - manifest and files are parsed duplicate-aware, so no value is silently last-wins;
 * - manifest size, file count, per-file size, total bytes and directory listing are capped.
 * A violation becomes a recorded problem (a validator `FAIL`), never a read outside the bundle.
 */
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, writeFile, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { RemoteExecutionObservation } from '../remote-execution/backend.ts'
import { DigestSchema, MvpResponseSchema, decodeStrictBase64, type Digest } from './contracts.ts'
import { sha256Digest } from './request.ts'
import { parseStrictJson } from './strict-json.ts'

/** Bounds on one untrusted bundle read; overflow is reported as a problem, not thrown. */
export const EVIDENCE_LIMITS = {
  /** The manifest itself. */
  maxManifestBytes: 1024 * 1024,
  /** Files the manifest may name, including artifacts. */
  maxFiles: 64,
  /** One file. */
  maxFileBytes: 8 * 1024 * 1024,
  /** All files together. */
  maxTotalBytes: 32 * 1024 * 1024,
  /** Artifact ids the manifest may map. */
  maxArtifacts: 64,
  /** Directory entries the unlisted-file scan may walk. */
  maxListedEntries: 256,
  /** Directory depth the unlisted-file scan may walk. */
  maxDepth: 8,
} as const

export const EvidenceManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  files: z.record(z.string(), DigestSchema),
  artifacts: z.record(z.string(), z.strictObject({
    file: z.string(),
    digest: DigestSchema,
    bytes: z.number().int().nonnegative(),
  })),
})
export type EvidenceManifest = z.infer<typeof EvidenceManifestSchema>

const EMPTY_MANIFEST: EvidenceManifest = { schemaVersion: 1, files: {}, artifacts: {} }

export interface EvidencePaths {
  readonly dir: string
  readonly request: string
  readonly response: string
  readonly stderr: string
  readonly exitCode: string
  readonly process: string
  readonly manifest: string
  readonly lifecycle?: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const absolute = (dir: string, path: string): string => join(dir, ...path.split('/'))
const O_NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0

/** Reject a manifest path that could escape the bundle directory by its string form. */
function assertSafeRelative(path: string): void {
  if (path === '' || path.startsWith('/') || path.includes('\\')) throw new Error(`Unsafe evidence path: ${path}`)
  if (path.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Unsafe evidence path: ${path}`)
  }
}

/** `target` as a bundle-relative POSIX path, or undefined when it is outside `root`. */
function containedRelative(root: string, target: string): string | undefined {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
  return rel.split(sep).join('/')
}

/** True when `real` is at or below `rootReal`; both are absolute, resolved paths. */
function isContained(rootReal: string, real: string): boolean {
  const rel = relative(rootReal, real)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

const fdPath = (handle: FileHandle): string =>
  process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : `/dev/fd/${handle.fd}`

/** The path the opened descriptor really names, so a rename after `open` cannot redirect it. */
async function openedPath(handle: FileHandle, fallback: string): Promise<string> {
  try {
    return await realpath(fdPath(handle))
  } catch {
    return await realpath(fallback)
  }
}

const artifactFile = (id: string): string =>
  `artifacts/${Buffer.from(id, 'utf8').toString('base64url')}.bin`

async function writeFileBounded(path: string, bytes: Uint8Array): Promise<void> {
  await writeFile(path, bytes, { mode: 0o600 })
}

/**
 * Write the observation into `dir`: exact request/response/stderr bytes, exit status, every
 * artifact the response declares, and a manifest over all of them.
 *
 * The caller places FER's lifecycle file in `dir` before calling this; it is included only when
 * its resolved path is inside `dir` (a sibling with a shared name prefix is not enough).
 */
export async function writeEvidenceBundle(
  dir: string,
  observation: RemoteExecutionObservation,
  options: { lifecyclePath?: string } = {},
): Promise<EvidencePaths> {
  await mkdir(join(dir, 'artifacts'), { recursive: true, mode: 0o700 })
  const lifecycleRelative = options.lifecyclePath ? containedRelative(dir, options.lifecyclePath) : undefined
  const paths = {
    dir,
    request: join(dir, 'request.ndjson'),
    response: join(dir, 'response.ndjson'),
    stderr: join(dir, 'stderr.log'),
    exitCode: join(dir, 'exit.code'),
    process: join(dir, 'process.json'),
    manifest: join(dir, 'manifest.json'),
    ...(lifecycleRelative && options.lifecyclePath ? { lifecycle: options.lifecyclePath } : {}),
  }
  await writeFileBounded(paths.request, observation.requestBytes)
  await writeFileBounded(paths.response, observation.responseBytes)
  await writeFileBounded(paths.stderr, observation.stderrBytes)
  const exitBytes = encoder.encode(observation.exitCode === null ? 'null' : String(observation.exitCode))
  await writeFileBounded(paths.exitCode, exitBytes)
  const processBytes = encoder.encode(JSON.stringify({ exitCode: observation.exitCode, timedOut: observation.timedOut }))
  await writeFileBounded(paths.process, processBytes)

  const files: Record<string, Digest> = {
    'request.ndjson': sha256Digest(observation.requestBytes),
    'response.ndjson': sha256Digest(observation.responseBytes),
    'stderr.log': sha256Digest(observation.stderrBytes),
    'exit.code': sha256Digest(exitBytes),
    'process.json': sha256Digest(processBytes),
  }
  const artifacts: EvidenceManifest['artifacts'] = {}
  let parsed: ReturnType<typeof MvpResponseSchema.safeParse>
  try {
    parsed = MvpResponseSchema.safeParse(parseStrictJson(decoder.decode(observation.responseBytes).trim()))
  } catch {
    parsed = { success: false } as ReturnType<typeof MvpResponseSchema.safeParse>
  }
  if (parsed.success) {
    const wireArtifacts = parsed.data.kind === 'result' ? parsed.data.artifacts : parsed.data.partial?.artifacts ?? []
    for (const artifact of wireArtifacts) {
      try {
        const bytes = decodeStrictBase64(artifact.data)
        const relative = artifactFile(artifact.id)
        assertSafeRelative(relative)
        await writeFileBounded(absolute(dir, relative), bytes)
        artifacts[artifact.id] = { file: relative, digest: sha256Digest(bytes), bytes: bytes.length }
        files[relative] = sha256Digest(bytes)
      } catch {
        // A malformed artifact is left out; the validator reports the missing evidence.
      }
    }
  }
  if (lifecycleRelative && paths.lifecycle) {
    try {
      files[lifecycleRelative] = sha256Digest(await readFile(paths.lifecycle))
    } catch {
      // FER did not persist a lifecycle file; nothing to include.
    }
  }
  const manifest: EvidenceManifest = EvidenceManifestSchema.parse({ schemaVersion: 1, files, artifacts })
  await writeFileBounded(paths.manifest, encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`))
  return paths
}

export interface LoadedEvidence {
  readonly dir: string
  readonly manifestBytes: Uint8Array
  readonly manifest: EvidenceManifest
  /** Every file named by the manifest, by its bundle-relative path. Missing or refused files are absent. */
  readonly files: ReadonlyMap<string, Uint8Array>
  /** Decoded artifact bytes by artifact id, when the artifact file is present. */
  readonly artifacts: ReadonlyMap<string, Uint8Array>
  /** Bundle-relative files present on disk but not named by the manifest. */
  readonly unlisted: readonly string[]
  /** Structural or containment problems; any entry forces the bundle check to FAIL. */
  readonly problems: readonly string[]
}

interface ListBudget { entries: number }

async function listFiles(dir: string, budget: ListBudget, prefix = ''): Promise<string[]> {
  if (prefix.split('/').filter(Boolean).length > EVIDENCE_LIMITS.maxDepth) {
    throw new Error(`listing exceeds the ${EVIDENCE_LIMITS.maxDepth}-level depth cap`)
  }
  const entries = await readdir(absolute(dir, prefix), { withFileTypes: true })
  const found: string[] = []
  for (const entry of entries) {
    budget.entries += 1
    if (budget.entries > EVIDENCE_LIMITS.maxListedEntries) {
      throw new Error(`listing exceeds the ${EVIDENCE_LIMITS.maxListedEntries}-entry cap`)
    }
    const relative = posix.join(prefix, entry.name)
    if (entry.isDirectory()) found.push(...await listFiles(dir, budget, relative))
    else found.push(relative)
  }
  return found
}

/**
 * Read exactly the size that was checked, through the open descriptor, never to an unbounded EOF.
 * One extra byte detects a file that grew after `fstat`; a shorter file is returned as-is and
 * fails the manifest digest later.
 */
export async function readBoundedFile(handle: FileHandle, checkedSize: number, label: string): Promise<Uint8Array> {
  const buffer = Buffer.alloc(checkedSize + 1)
  let offset = 0
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  if (offset > checkedSize) throw new Error(`${label} changed size while being read`)
  return Uint8Array.from(buffer.subarray(0, offset))
}

/**
 * Open one file without following a symlink, read it through the descriptor, and prove the
 * descriptor's real path is inside the bundle. The open is the check: a path swapped to a symlink
 * fails here with `ELOOP` rather than redirecting the read.
 */
async function readContained(rootReal: string, target: string, limit: number, label: string): Promise<Uint8Array> {
  const handle = await open(target, constants.O_RDONLY | O_NOFOLLOW)
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) throw new Error(`${label} is not a regular file`)
    if (stats.nlink !== 1) throw new Error(`${label} has ${stats.nlink} links; hardlinks are not accepted`)
    if (stats.size > limit) throw new Error(`${label} exceeds the ${limit}-byte per-file cap`)
    const real = await openedPath(handle, target)
    if (!isContained(rootReal, real)) throw new Error(`${label} resolves outside the bundle`)
    return await readBoundedFile(handle, stats.size, label)
  } finally {
    await handle.close()
  }
}

/**
 * Read a bundle without trusting it. Structural problems (unreadable manifest, a symlink or an
 * oversized file, exceeding a read cap) are returned in `problems`; the validator turns any of
 * them into a `FAIL`. This function does not throw for untrusted input.
 */
export async function loadEvidenceBundle(dir: string): Promise<LoadedEvidence> {
  const problems: string[] = []
  let manifestBytes: Uint8Array = new Uint8Array()
  let manifest: EvidenceManifest = EMPTY_MANIFEST
  let rootReal: string | undefined

  try {
    const rootStats = await lstat(dir)
    if (rootStats.isSymbolicLink()) throw new Error('bundle root is a symlink')
    if (!rootStats.isDirectory()) throw new Error('bundle root is not a directory')
    rootReal = await realpath(dir)
  } catch (error) {
    problems.push(`bundle directory is unreadable: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (rootReal) {
    try {
      const manifestPath = join(dir, 'manifest.json')
      const bytes = await readContained(rootReal, manifestPath, EVIDENCE_LIMITS.maxManifestBytes, 'manifest.json')
      manifestBytes = bytes
      manifest = EvidenceManifestSchema.parse(parseStrictJson(decoder.decode(bytes)))
    } catch (error) {
      problems.push(`manifest.json is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const files = new Map<string, Uint8Array>()
  const artifactIds = Object.keys(manifest.artifacts)
  if (rootReal) {
    if (artifactIds.length > EVIDENCE_LIMITS.maxArtifacts) {
      problems.push(`manifest maps more than ${EVIDENCE_LIMITS.maxArtifacts} artifacts`)
    }
    const paths = Object.keys(manifest.files)
    if (paths.length > EVIDENCE_LIMITS.maxFiles) {
      problems.push(`manifest names more than ${EVIDENCE_LIMITS.maxFiles} files`)
    } else {
      let total = 0
      for (const path of paths) {
        if (total > EVIDENCE_LIMITS.maxTotalBytes) {
          problems.push(`bundle exceeds the ${EVIDENCE_LIMITS.maxTotalBytes}-byte total cap`)
          break
        }
        try {
          assertSafeRelative(path)
          const bytes = await readContained(rootReal, absolute(dir, path), EVIDENCE_LIMITS.maxFileBytes, path)
          if (total + bytes.length > EVIDENCE_LIMITS.maxTotalBytes) {
            problems.push(`bundle exceeds the ${EVIDENCE_LIMITS.maxTotalBytes}-byte total cap`)
            break
          }
          total += bytes.length
          files.set(path, bytes)
        } catch (error) {
          problems.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }

  const artifacts = new Map<string, Uint8Array>()
  if (artifactIds.length <= EVIDENCE_LIMITS.maxArtifacts) {
    for (const id of artifactIds) {
      const entry = manifest.artifacts[id]!
      const bytes = files.get(entry.file)
      if (bytes) artifacts.set(id, bytes)
      else problems.push(`artifact ${id}: file ${entry.file} is missing or refused`)
    }
  }

  let unlisted: string[] = []
  // A listing cannot say anything useful when the manifest itself was refused; skip the walk.
  if (rootReal && problems.length === 0) {
    try {
      const listed = new Set(Object.keys(manifest.files))
      unlisted = (await listFiles(dir, { entries: 0 })).filter(path => path !== 'manifest.json' && !listed.has(path))
    } catch (error) {
      problems.push(`bundle directory listing failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { dir, manifestBytes, manifest, files, artifacts, unlisted, problems }
}
