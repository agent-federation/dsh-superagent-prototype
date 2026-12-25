/**
 * Discovery of the runtime-evolution announcement of design record 024 (#270, design in #263, schema in #269): it resolves the
 * announcement asset and its signature bundle inside the GitHub release that publishes `dsh-runtime-release.json`, reads both through
 * one bounded request per asset, and answers with the raw bytes, their source metadata and, only once the #269 schema accepts the pair,
 * the parsed announcement.
 *
 * The release is the unit of discovery (§4): the announcement is an asset of that release, not a claim hosted elsewhere, so no registry,
 * well-known path, GitHub API listing or token-bearing origin is read. The names are the design's well-known pair, `ANNOUNCEMENT_ASSET`
 * and `ANNOUNCEMENT_BUNDLE_ASSET`, and their URLs are derived from the release's own repository and tag, so a pair can only be assembled
 * from one release's assets directory.
 *
 * Bounds: one request per asset, an explicit deadline over the whole read, and a body cap. The cache keeps the raw bytes and their source
 * metadata only — never a parsed document or an acceptance — so a cached read goes through the same schema as a fetched one and a stale
 * refetch cannot become an implicit acceptance. Caching is allowed by §4 and expiry stays context (§5.2).
 *
 * This module verifies nothing: no signature, certificate, trust anchor, manifest digest, record, receipt, adoption or pin. It says what
 * it fetched and whether the schema accepts it, and nothing about whether the publisher is trusted. That is #271's work.
 */
import { createHash } from 'node:crypto'
import { ANNOUNCEMENT_ASSET, ANNOUNCEMENT_BUNDLE_ASSET, AnnouncementError, readAnnouncementText, type AnnouncementReading, type RuntimeAnnouncement } from './announcement.ts'
import { MANIFEST_ASSET } from './manifest.ts'

/** The only origin discovery reads: the public release asset host, which needs no credential. */
export const RELEASE_ORIGIN = 'https://github.com' as const
/** The longest asset body discovery reads; a longer one is refused before or while its body is read. */
export const MAX_ASSET_BYTES = 256 * 1024
/** The deadline over one discovery, its two assets together. */
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000
/** How many releases the default cache keeps; the least recently used is dropped first. */
export const DEFAULT_CACHE_ENTRIES = 8

/** A release, canonicalized: the repository it belongs to, its tag, and its assets directory. */
export interface ReleaseRef { repository: string, tag: string, release_url: string }

/** The assets discovery resolves in one release, by their well-known names. */
export interface ReleaseAssetPair {
  announcement: { name: string, url: string }
  bundle: { name: string, url: string }
  manifest: { name: string, url: string }
}

/** The closed refusal vocabulary of discovery: one stable code per reason no announcement pair was produced. */
export type DiscoveryRefusalCode =
  | 'invalid_release'
  | 'missing_asset'
  | 'mismatched_asset_pair'
  | 'asset_url_refused'
  | 'http_error'
  | 'timeout'
  | 'network_error'
  | 'oversized_asset'
  | 'malformed_document'

/**
 * A refusal to discover an announcement. `code` is closed and stable, `asset` names the asset it is about and the message is for a
 * person. A refusal never carries a body: refused bytes are discarded, not kept as evidence.
 */
export class AnnouncementDiscoveryError extends Error {
  readonly code: DiscoveryRefusalCode
  readonly asset: string
  /** The status of a non-2xx answer, when that is why an asset was refused. */
  readonly status: number | null
  /** The schema's own refusal, when the document, not the transfer, is why discovery stopped. */
  readonly cause: AnnouncementError | null
  constructor(code: DiscoveryRefusalCode, asset: string, message: string, status: number | null = null, cause: AnnouncementError | null = null) {
    super(message)
    this.name = 'AnnouncementDiscoveryError'
    this.code = code
    this.asset = asset
    this.status = status
    this.cause = cause
  }
}

/**
 * The bytes one asset arrived as, with where they came from. `digest` is the plain sha256 of the body — a receipt's record of what was
 * read, never a check of anything.
 */
export interface DiscoveredAsset {
  name: string
  url: string
  bytes: Buffer
  digest: string
  content_type: string | null
  etag: string | null
  /** Whether this read came from the cache rather than the network. */
  from_cache: boolean
}

/** What to discover: a release by repository and tag, or the release page or assets URL an operator copied. */
export type DiscoverySource =
  | { repository: string, tag: string }
  | { release_url: string }

/**
 * A discovered pair. The announcement is present only when the schema accepted it and its own id covers its body; `expired` reports the
 * caller's observation past `expires_at` as context, and says nothing about adoption.
 */
export interface DiscoveredAnnouncement {
  /** The repository and tag of the release the pair came from. */
  repository: string
  tag: string
  /** The release's assets directory; every asset URL below starts with it. */
  release_url: string
  assets: ReleaseAssetPair
  /** The announcement asset as received: the bytes a #271 verifier would sign-check, not this module. */
  announcement_asset: DiscoveredAsset
  /** The signature bundle as received; discovery reads it as opaque bytes and never as a signature. */
  bundle_asset: DiscoveredAsset
  /** The announcement, read through the schema and its id checked; expiry is context only (§5.2). */
  reading: AnnouncementReading
  /** The validated document of `reading`, for a caller that wants the announcement without the wrapper. */
  announcement: RuntimeAnnouncement
  /** Whether the whole pair was answered from the cache; a cached read is still read through the schema on every call. */
  from_cache: boolean
}

/** The fetch discovery is given: the platform `fetch`, or a test double. */
export type DiscoveryFetch = (input: string, init: RequestInit) => Promise<Response>

/** What one discovery needs: a fetch, the instant to read at, and the bounds. */
export interface DiscoveryOptions {
  fetch: DiscoveryFetch
  /** The instant the announcement is read at; this module reads no clock for it. */
  observed_at: string
  /** The deadline over both assets and the release manifest together. */
  timeout_ms?: number
  /** The longest one asset body may be. */
  max_bytes?: number
  /** The cache to read and fill; one per receiver, shared by calls. */
  cache?: DiscoveryCache
}

const OWNER_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const TAG = /^[0-9A-Za-z][0-9A-Za-z._/-]{0,127}$/
/**
 * The one URL shape discovery asks: one asset, by name, of one release. No query, no fragment, no userinfo and no other host, so neither a
 * caller nor a document can widen discovery to a panel route, a token-bearing origin or another release.
 */
const ASSET_PATH = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download\/[0-9A-Za-z][0-9A-Za-z._/-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** The assets directory of one release, without a trailing slash. */
export const releaseAssetsUrl = (repository: string, tag: string): string => `${RELEASE_ORIGIN}/${repository}/releases/download/${tag}`

/** Refuses a tag that is not one path segment sequence naming a release: no empty, `.` or `..` part. */
const isTag = (tag: string): boolean => TAG.test(tag) && !tag.split('/').some(part => part === '' || part === '.' || part === '..')

/**
 * The release one source names, canonicalized. A repository and tag are checked, and a release page or assets URL is reduced to the
 * repository and tag it names; anything else — another host, a single asset URL, a query string — is refused before a request is made.
 */
export function resolveRelease(source: DiscoverySource): ReleaseRef {
  if ('repository' in source) {
    if (!OWNER_NAME.test(source.repository) || source.repository.split('/').length !== 2) throw refuse('invalid_release', 'release', `repository ${JSON.stringify(source.repository)} is not owner/name`)
    if (!isTag(source.tag)) throw refuse('invalid_release', 'release', `tag ${JSON.stringify(source.tag)} is not a release tag`)
    return { repository: source.repository, tag: source.tag, release_url: releaseAssetsUrl(source.repository, source.tag) }
  }
  let url: URL
  try { url = new URL(source.release_url) }
  catch { throw refuse('invalid_release', 'release', 'the release URL is not a URL') }
  // A release page and its assets directory are the two forms an operator copies; both name the same release.
  // A trailing slash is the same release; the path is compared without it so one form is not a refusal and the other a release.
  const path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname
  const page = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/tag\/([^/]+)$/.exec(path)
  const directory = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download\/([^/]+)$/.exec(path)
  const match = page ?? directory
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || match === null) {
    throw refuse('invalid_release', 'release', 'the release URL is not an unauthenticated https://github.com/<owner>/<name>/releases/ page or assets directory')
  }
  const [owner = '', name = ''] = url.pathname.split('/').filter(part => part !== '')
  const repository = `${owner}/${name}`
  const tag = decodeURIComponentSafe(match[1] ?? '')
  if (!OWNER_NAME.test(repository) || !isTag(tag)) throw refuse('invalid_release', 'release', 'the release URL does not name one repository and a tag')
  return { repository, tag, release_url: releaseAssetsUrl(repository, tag) }
}

/** A path segment as a tag: a percent-encoded one is read back, and one that does not decode is refused rather than guessed. */
function decodeURIComponentSafe(segment: string): string {
  try { return decodeURIComponent(segment) }
  catch { throw refuse('invalid_release', 'release', 'the release URL tag is not a valid path segment') }
}

/** The three assets of one release: the pair and the manifest that ties them to the release. */
export function resolveReleaseAssetPair(release: ReleaseRef): ReleaseAssetPair {
  const asset = (name: string): { name: string, url: string } => ({ name, url: `${release.release_url}/${name}` })
  return { announcement: asset(ANNOUNCEMENT_ASSET), bundle: asset(ANNOUNCEMENT_BUNDLE_ASSET), manifest: asset(MANIFEST_ASSET) }
}

/** One refusal, thrown; a helper so every refusal site reads as one line. */
function refuse(code: DiscoveryRefusalCode, asset: string, message: string, status: number | null = null): AnnouncementDiscoveryError {
  return new AnnouncementDiscoveryError(code, asset, message, status)
}

/**
 * The URL of one asset of the release discovery resolved, or a refusal. Every request goes through it, so no name, URL or redirect can
 * reach another release, another origin or a query-bearing route: discovery reads one public release directory and nothing else.
 */
export function assertAssetUrl(url: string, release: ReleaseRef): string {
  const path = ((): string => { try { return new URL(url).pathname } catch { throw refuse('asset_url_refused', url, 'the asset URL is not a URL') } })()
  if (!url.startsWith(`${release.release_url}/`)) throw refuse('asset_url_refused', path, `the asset URL is not under ${release.release_url}`)
  const asset = url.slice(release.release_url.length)
  // The asset is one path segment: a name with a slash, a query or a fragment is another route, not an asset of this release.
  if (!ASSET_PATH.test(path) || asset.split('/').length !== 2 || /[?#]/.test(asset)) {
    throw refuse('asset_url_refused', path, `${url} is not one asset of ${release.release_url}`)
  }
  return url
}

/**
 * A bounded cache of one release's asset bodies. It stores bytes and their source metadata, never a parsed announcement or an acceptance,
 * so every call reads what it returns through the schema again: a cache hit is exactly as unverified — and as cheap to refuse — as a
 * fresh fetch, and a stale entry can only make a document stale, never accepted.
 */
export class DiscoveryCache {
  private readonly entries = new Map<string, DiscoveredAsset>()
  private readonly limit: number
  constructor(limit = DEFAULT_CACHE_ENTRIES) {
    if (!Number.isInteger(limit) || limit < 1) throw new TypeError('the cache holds at least one entry')
    this.limit = limit
  }

  /** How many assets are cached, so a caller can see the bound hold. */
  get size(): number { return this.entries.size }

  /** Reads one asset and marks it the most recently used. */
  get(url: string): DiscoveredAsset | undefined {
    const entry = this.entries.get(url)
    if (entry === undefined) return undefined
    this.entries.delete(url)
    this.entries.set(url, entry)
    return { ...entry, bytes: Buffer.from(entry.bytes), from_cache: true }
  }

  /** Stores one asset; the least recently used is dropped once the cache is full. */
  set(url: string, asset: DiscoveredAsset): void {
    this.entries.delete(url)
    this.entries.set(url, { ...asset, bytes: Buffer.from(asset.bytes), from_cache: false })
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  clear(): void { this.entries.clear() }
}

const sha256 = (bytes: Buffer): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
/** Whether an error is the deadline's abort rather than a network failure. */
const isAbort = (error: unknown): boolean => error instanceof Error && (/abort/i.test(error.name) || /abort|timed? ?out/i.test(error.message))
/** The message of an unknown error, without its stack. */
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * One asset body, read up to the cap. A declared length over the cap is refused before the body is read, and a body that passes it is
 * cancelled as soon as it does, so an oversized asset costs its first cap-worth of bytes and no more.
 */
async function readBounded(response: Response, url: string, max: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > max) throw refuse('oversized_asset', url, `${url} declares ${String(declared)} bytes, more than discovery reads (${String(max)})`)
  if (response.body === null) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > max) {
        await reader.cancel().catch(() => { /* the refusal is the length, not the cancel. */ })
        throw refuse('oversized_asset', url, `${url} is longer than discovery reads (${String(max)} bytes)`)
      }
      chunks.push(Buffer.from(value))
    }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks, total)
}

/**
 * The body of one asset of the release: from the cache when it was read before, else one request. Every request has the same shape — a
 * `GET` under the deadline, no credentials and no redirect followed — and an answer that leaves the release directory or the deadline is
 * a refusal, not a body.
 */
export async function fetchAsset(url: string, release: ReleaseRef, options: DiscoveryOptions, deadline: number): Promise<DiscoveredAsset> {
  assertAssetUrl(url, release)
  const cached = options.cache?.get(url)
  if (cached !== undefined) return cached
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw refuse('timeout', url, `${url} was not reached before the discovery deadline`)
  let response: Response
  try {
    response = await options.fetch(url, { method: 'GET', redirect: 'error', credentials: 'omit', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(remaining) })
  } catch (error) {
    throw isAbort(error) ? refuse('timeout', url, `${url} did not answer before the discovery deadline`) : refuse('network_error', url, `${url} could not be reached: ${messageOf(error)}`)
  }
  // `redirect: 'error'` already refuses a redirect; a final URL that differs is refused again, so no fetch configuration moves discovery.
  const served = response.url === '' ? url : response.url
  if (served !== url) {
    await response.body?.cancel().catch(() => { /* refused bytes are discarded. */ })
    throw refuse('asset_url_refused', url, `${url} was served from ${served}, not from the release asset itself`)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => { /* refused bytes are discarded. */ })
    const status = response.status
    const code: DiscoveryRefusalCode = status === 404 || status === 410 ? 'missing_asset' : 'http_error'
    throw refuse(code, url, `${url} answered ${`${String(status)} ${response.statusText}`.trim()}`, status)
  }
  let bytes: Buffer
  try { bytes = await readBounded(response, url, options.max_bytes ?? MAX_ASSET_BYTES) }
  catch (error) {
    if (error instanceof AnnouncementDiscoveryError) throw error
    throw isAbort(error) ? refuse('timeout', url, `${url} did not finish before the discovery deadline`) : refuse('network_error', url, `${url} could not be read: ${messageOf(error)}`)
  }
  const asset: DiscoveredAsset = {
    name: url.slice(url.lastIndexOf('/') + 1),
    url,
    bytes,
    digest: sha256(bytes),
    content_type: response.headers.get('content-type'),
    etag: response.headers.get('etag'),
    from_cache: false,
  }
  options.cache?.set(url, asset)
  return asset
}

/**
 * Discovers the announcement pair of one release: the pair's two assets and the release's `dsh-runtime-release.json`, one bounded request
 * each, and the parsed announcement only once the pair belongs to that release and the #269 schema accepts it.
 *
 * A non-2xx answer, a timeout, a network failure, an oversized body, a URL outside the release and a document the schema refuses are typed
 * refusals. Expiry is `reading.expired`, context and never a refusal.
 */
export async function discoverAnnouncement(source: DiscoverySource, options: DiscoveryOptions): Promise<DiscoveredAnnouncement> {
  const release = resolveRelease(source)
  const assets = resolveReleaseAssetPair(release)
  const timeout = options.timeout_ms ?? DEFAULT_DISCOVERY_TIMEOUT_MS
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60_000) throw new TypeError('timeout_ms is between 1 and 60000')
  const deadline = Date.now() + timeout
  const [announcementAsset, bundleAsset, manifestAsset] = await Promise.all([
    fetchAsset(assets.announcement.url, release, options, deadline),
    fetchAsset(assets.bundle.url, release, options, deadline),
    fetchAsset(assets.manifest.url, release, options, deadline),
  ])
  checkPair(release, assets, announcementAsset, bundleAsset)
  const reading = readAnnouncement(announcementAsset, options)
  // The manifest is read but not adjudicated: discovery only says its release published one, so the pair has a release to belong to.
  readReleaseManifest(manifestAsset)
  return {
    repository: release.repository,
    tag: release.tag,
    release_url: release.release_url,
    assets,
    announcement_asset: announcementAsset,
    bundle_asset: bundleAsset,
    reading,
    announcement: reading.announcement,
    from_cache: announcementAsset.from_cache && bundleAsset.from_cache && manifestAsset.from_cache,
  }
}

/**
 * Whether the two assets really are one release's pair: the announced document names the bundle and the release assets directory that
 * discovery read, and the bundle is a distinct, non-empty body. An announcement that points its evidence elsewhere, or a bundle that is
 * the document itself, is `mismatched_asset_pair`: the release does not carry the pair the document claims.
 */
function checkPair(release: ReleaseRef, assets: ReleaseAssetPair, announcement: DiscoveredAsset, bundle: DiscoveredAsset): void {
  if (announcement.bytes.length === 0 || bundle.bytes.length === 0) {
    throw refuse('mismatched_asset_pair', announcement.bytes.length === 0 ? announcement.name : bundle.name, 'an empty asset is not half of an announcement pair')
  }
  if (announcement.digest === bundle.digest) {
    throw refuse('mismatched_asset_pair', bundle.name, `${bundle.name} is byte-identical to ${announcement.name}, so it is not a detached signature of it`)
  }
  let evidence: { announcement_bundle_asset?: unknown, release_assets_base?: unknown }
  try { evidence = (JSON.parse(announcement.bytes.toString('utf8')) as { evidence?: typeof evidence }).evidence ?? {} }
  catch { return /* not JSON at all: the schema read refuses it below, with its own message. */ }
  if (evidence.announcement_bundle_asset !== assets.bundle.name) {
    throw refuse('mismatched_asset_pair', announcement.name, `${announcement.name} names its bundle ${JSON.stringify(evidence.announcement_bundle_asset)}, not the ${assets.bundle.name} of ${release.release_url}`)
  }
  if (typeof evidence.release_assets_base !== 'string' || evidence.release_assets_base !== `${release.release_url}/`) {
    throw refuse('mismatched_asset_pair', announcement.name, `${announcement.name} names the assets of ${JSON.stringify(evidence.release_assets_base)}, not of ${release.release_url}`)
  }
}

/**
 * The announcement, read through the #269 schema and its own id. The schema's refusals (an unsupported schema, a duplicate member, a wrong
 * signer binding, an id that does not cover the body, a future instant) are `malformed_document` here, with the schema's code on `cause`:
 * discovery's vocabulary is about producing a pair, and readers that record the finer reason read `cause.code`.
 */
function readAnnouncement(asset: DiscoveredAsset, options: DiscoveryOptions): AnnouncementReading {
  try {
    return readAnnouncementText(asset.bytes.toString('utf8'), { observed_at: options.observed_at })
  } catch (error) {
    if (error instanceof AnnouncementError) throw new AnnouncementDiscoveryError('malformed_document', asset.name, `${asset.name} is not an announcement (${error.code}): ${error.message}`, null, error)
    throw error
  }
}

/** The release manifest of the same release, read only to confirm the release publishes one; no digest, image or sequence is compared. */
function readReleaseManifest(asset: DiscoveredAsset): void {
  if (asset.bytes.length === 0) throw refuse('mismatched_asset_pair', asset.name, `${asset.name} is empty, so the release publishes no readable manifest`)
}
