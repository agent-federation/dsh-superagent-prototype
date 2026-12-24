/**
 * Raw Stage A evidence bundle: exact bytes, artifact bytes and an integrity manifest.
 *
 * The bundle is untrusted input to the validator; `manifest.json` detects accidental or partial
 * modification inside it, and is not a root of trust. The trusted `PocTicket` lives in the host
 * store outside this directory.
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { z } from 'zod'
import type { RemoteExecutionObservation } from '../remote-execution/backend.ts'
import { DigestSchema, MvpResponseSchema, decodeStrictBase64, type Digest } from './contracts.ts'
import { sha256Digest } from './request.ts'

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
const absolute = (dir: string, relative: string): string => join(dir, ...relative.split('/'))

/** Reject a manifest path that could escape the bundle directory. */
function assertSafeRelative(path: string): void {
  if (path === '' || path.startsWith('/') || path.includes('\\')) throw new Error(`Unsafe evidence path: ${path}`)
  if (path.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Unsafe evidence path: ${path}`)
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
 * The caller places FER's lifecycle file in `dir` before calling this; it is included when present.
 */
export async function writeEvidenceBundle(
  dir: string,
  observation: RemoteExecutionObservation,
  options: { lifecyclePath?: string } = {},
): Promise<EvidencePaths> {
  await mkdir(join(dir, 'artifacts'), { recursive: true, mode: 0o700 })
  const paths = {
    dir,
    request: join(dir, 'request.ndjson'),
    response: join(dir, 'response.ndjson'),
    stderr: join(dir, 'stderr.log'),
    exitCode: join(dir, 'exit.code'),
    process: join(dir, 'process.json'),
    manifest: join(dir, 'manifest.json'),
    ...(options.lifecyclePath && options.lifecyclePath.startsWith(dir) ? { lifecycle: options.lifecyclePath } : {}),
  }
  await writeFileBounded(paths.request, observation.requestBytes)
  await writeFileBounded(paths.response, observation.responseBytes)
  await writeFileBounded(paths.stderr, observation.stderrBytes)
  await writeFileBounded(paths.exitCode, encoder.encode(observation.exitCode === null ? 'null' : String(observation.exitCode)))
  const processBytes = encoder.encode(JSON.stringify({ exitCode: observation.exitCode, timedOut: observation.timedOut }))
  await writeFileBounded(paths.process, processBytes)

  const files: Record<string, Digest> = {
    'request.ndjson': sha256Digest(observation.requestBytes),
    'response.ndjson': sha256Digest(observation.responseBytes),
    'stderr.log': sha256Digest(observation.stderrBytes),
    'exit.code': sha256Digest(encoder.encode(observation.exitCode === null ? 'null' : String(observation.exitCode))),
    'process.json': sha256Digest(processBytes),
  }
  const artifacts: EvidenceManifest['artifacts'] = {}
  let parsed: ReturnType<typeof MvpResponseSchema.safeParse>
  try {
    parsed = MvpResponseSchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(observation.responseBytes).trim()))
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
  if (paths.lifecycle) {
    try {
      files['lifecycle.json'] = sha256Digest(await readFile(paths.lifecycle))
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
  /** Every file named by the manifest, by its bundle-relative path. Missing files are absent. */
  readonly files: ReadonlyMap<string, Uint8Array>
  /** Decoded artifact bytes by artifact id, when the artifact file is present. */
  readonly artifacts: ReadonlyMap<string, Uint8Array>
  /** Bundle-relative files present on disk but not named by the manifest. */
  readonly unlisted: readonly string[]
}

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(absolute(dir, prefix), { withFileTypes: true })
  const found: string[] = []
  for (const entry of entries) {
    const relative = posix.join(prefix, entry.name)
    if (entry.isDirectory()) found.push(...await listFiles(dir, relative))
    else found.push(relative)
  }
  return found
}

/** Read a bundle without trusting it; every path is checked against traversal. */
export async function loadEvidenceBundle(dir: string): Promise<LoadedEvidence> {
  const manifestBytes = Uint8Array.from(await readFile(join(dir, 'manifest.json')))
  const manifest = EvidenceManifestSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)))
  const files = new Map<string, Uint8Array>()
  for (const relative of Object.keys(manifest.files)) {
    assertSafeRelative(relative)
    files.set(relative, Uint8Array.from(await readFile(absolute(dir, relative))))
  }
  const artifacts = new Map<string, Uint8Array>()
  for (const [id, entry] of Object.entries(manifest.artifacts)) {
    assertSafeRelative(entry.file)
    const bytes = files.get(entry.file)
    if (bytes) artifacts.set(id, bytes)
  }
  const listed = new Set(Object.keys(manifest.files))
  const unlisted = (await listFiles(dir)).filter(relative => relative !== 'manifest.json' && !listed.has(relative))
  return { dir, manifestBytes, manifest, files, artifacts, unlisted }
}
