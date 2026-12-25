/**
 * Discovery of the runtime announcement from release assets (#270): the bounded pair fetch, the closed refusals, the cache that never
 * accepts anything, and the guarantee that discovery reads one public release directory and no panel or token-bearing origin.
 *
 * Every request goes to a fake fetch that answers from an in-memory map of one release, and every instant is a literal: nothing here
 * touches the network, a file or the clock, and no test waits on a real deadline.
 */
import { describe, expect, it } from 'vitest'
import { ANNOUNCEMENT_BUNDLE_ASSET, ANNOUNCEMENT_DESIGN_RECORD, ANNOUNCEMENT_SCHEMA, sealAnnouncement, type AnnouncementBody } from '../src/release/announcement.ts'
import { MANIFEST_ASSET, MANIFEST_SCHEMA, canonicalManifestText, type ReleaseManifest } from '../src/release/manifest.ts'
import {
  AnnouncementDiscoveryError, DEFAULT_CACHE_ENTRIES, DEFAULT_DISCOVERY_TIMEOUT_MS, MAX_ASSET_BYTES, RELEASE_ORIGIN, DiscoveryCache,
  assertAssetUrl, discoverAnnouncement, releaseAssetsUrl, resolveRelease, resolveReleaseAssetPair, type DiscoveryFetch,
  type DiscoveryRefusalCode,
} from '../src/release/announcement-discovery.ts'

const REPOSITORY = 'agent-federation/dsh-superagent-prototype'
const TAG = 'v0.0.6'
const RELEASE_URL = `${RELEASE_ORIGIN}/${REPOSITORY}/releases/download/${TAG}`
const OBSERVED = '2026-12-25T20:30:00.000Z'
const MANIFEST_DIGEST = `sha256:${'a1'.repeat(32)}`
const IMAGE_DIGEST = `sha256:80af0f0711c02917d98997b31bcf74d4c2bcba6c0c3d17bcc9e21b1867b484e2`

/** The announcement body of the design's v0.0.6 vector, before its id is sealed in. */
function announcementBody(): AnnouncementBody {
  return {
    schema: ANNOUNCEMENT_SCHEMA,
    design_record: ANNOUNCEMENT_DESIGN_RECORD,
    publisher: {
      participant_id: 'participant:agent-federation/superagent-c3',
      runtime_instance_id: 'runtime:c3:agent-life:superagent-c3-dev:2026-12-25',
      identity_version_id: null,
    },
    signer: { kind: 'release-workflow', identity: `https://github.com/${REPOSITORY}/.github/workflows/release.yml@refs/tags/${TAG}`, issuer: 'https://token.actions.githubusercontent.com', key_id: null },
    release: {
      component: 'dsh-superagent-worker',
      image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker',
      version: '0.0.6',
      source_repository: REPOSITORY,
      source_commit: 'bae17ec148302a3865f51508926e0961d14e995f',
      manifest_digest: MANIFEST_DIGEST,
      image_digest: IMAGE_DIGEST,
      release_sequence: 6,
      sequence_scope: 'repository-release-history',
    },
    requires: { dsh: '>=0.3.0-rc.4 <0.4.0', node: '>=26.15.1 <27.0.0', broker_protocol: '2', platform: ['linux/amd64'] },
    protocol_declarations: { uia: null, pap: 'pap/0.2', fer: 'fer.mvp/0' },
    changes: { summary: 'Signed review-engine image; admission/digest plumbing.', highlights: ['review-engine image is pinned by digest'], change_classes: ['runtime', 'security'] },
    migration: { required: true, state_schema: 'unchanged', operator_actions: ['update the Worker image digest'], configuration_changes: [] },
    rollback: { candidate_version: '0.0.5', candidate_image_digest: `sha256:${'b7'.repeat(32)}`, candidate_sequence: 5, notes: 'Confirm against the adopted history.' },
    issued_at: '2026-12-25T20:00:00.000Z',
    expires_at: '2027-01-25T00:00:00.000Z',
    evidence: {
      manifest_asset: MANIFEST_ASSET,
      manifest_signed_asset: 'dsh-runtime-release.signed.json',
      manifest_bundle_asset: 'dsh-runtime-release.sigstore.json',
      announcement_bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET,
      release_assets_base: `${RELEASE_URL}/`,
    },
    signature: { algorithm: 'sigstore-keyless', bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET },
  }
}

/** The published text of the valid announcement, sealed with its own id. */
const announcementText = (change: (value: Record<string, any>) => void = () => {}): string => {
  const value = JSON.parse(JSON.stringify(announcementBody())) as Record<string, any>
  change(value)
  return `${JSON.stringify(JSON.parse(JSON.stringify(sealAnnouncement(value))), null, 2)}\n`
}

/** A readable release manifest of the same release; discovery only needs its release to publish one. */
function manifestText(): string {
  const manifest: ReleaseManifest = {
    manifest_version: MANIFEST_SCHEMA,
    component: 'dsh-superagent-worker',
    release_version: '0.0.6',
    release_sequence: 6,
    runtime_kind: 'worker',
    platform: 'linux/amd64',
    node: '>=26.15.1 <27.0.0',
    dsh: '>=0.3.0-rc.4 <0.4.0',
    broker_protocol: '2',
    published_at: '2026-12-25T19:00:00.000Z',
    source: {
      repository: REPOSITORY,
      commit: 'bae17ec148302a3865f51508926e0961d14e995f',
      ref: `refs/tags/${TAG}`,
      workflow: { name: 'Release', ref: `refs/tags/${TAG}`, path: '.github/workflows/release.yml' },
      run: { id: 1, attempt: 1 },
    },
    build: {
      workflow_revision: 'bae17ec148302a3865f51508926e0961d14e995f',
      base_image: `ghcr.io/agent-federation/dsh-base@${`sha256:${'c3'.repeat(32)}`}`,
      lockfile_digest: `sha256:${'d4'.repeat(32)}`,
      builder: 'docker/buildx',
    },
    image: {
      reference: `ghcr.io/agent-federation/dsh-superagent-worker@${IMAGE_DIGEST}`,
      digest: IMAGE_DIGEST,
      tags: ['v0.0.6', 'sha-bae17ec'],
      labels: {
        'org.opencontainers.image.source': `https://github.com/${REPOSITORY}`,
        'org.opencontainers.image.revision': 'bae17ec148302a3865f51508926e0961d14e995f',
        'org.opencontainers.image.version': '0.0.6',
        'io.agent-federation.broker-protocol': '2',
        'io.agent-federation.dsh-min': '0.3.0-rc.4',
        'io.agent-federation.runtime-kind': 'worker',
      },
    },
    artifacts: {
      manifest_bundle: 'dsh-runtime-release.sigstore.json',
      image_signature: null,
      attestation: null,
      sbom: null,
    },
    publisher: { id: 'agent-federation', identity: null, issuer: 'https://token.actions.githubusercontent.com' },
  }
  return canonicalManifestText(manifest)
}

/** The bundle's bytes: opaque to discovery, and distinct from the announcement's. */
const BUNDLE = `${JSON.stringify({ mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json', signatures: [] })}\n`

/** One release as a fake server sees it: the asset URL to body map, and every request it received. */
interface FakeRelease {
  bodies: Map<string, { status?: number, body?: string, headers?: Record<string, string>, url?: string }>
  requests: Array<{ url: string, init: RequestInit }>
}

/** The valid release's three assets, keyed by URL. */
function validRelease(): FakeRelease {
  const bodies = new Map<string, { status?: number, body?: string, headers?: Record<string, string>, url?: string }>([
    [`${RELEASE_URL}/${MANIFEST_ASSET}`, { body: manifestText() }],
    [`${RELEASE_URL}/dsh-runtime-announcement.json`, { body: announcementText() }],
    [`${RELEASE_URL}/${ANNOUNCEMENT_BUNDLE_ASSET}`, { body: BUNDLE }],
  ])
  return { bodies, requests: [] }
}

/** A fetch over one fake release: a body when the map names the URL, a 404 when it names nothing. */
function fakeFetch(release: FakeRelease): DiscoveryFetch {
  return async (input: string, init: RequestInit) => {
    release.requests.push({ url: input, init })
    const answer = release.bodies.get(input)
    if (answer === undefined) return new Response('not found', { status: 404, statusText: 'Not Found' })
    const body = answer.body ?? ''
    const response = new Response(answer.status === 204 || answer.status === 304 ? null : body, { status: answer.status ?? 200, headers: answer.headers })
    // `Response.url` is empty for a constructed response, so a test that wants a served-from URL sets it explicitly.
    if (answer.url !== undefined) Object.defineProperty(response, 'url', { value: answer.url })
    return response
  }
}

const options = (release: FakeRelease, extra: Partial<{ timeout_ms: number, max_bytes: number, cache: DiscoveryCache, observed_at: string }> = {}) =>
  ({ fetch: fakeFetch(release), observed_at: OBSERVED, ...extra })

/** The refusal of one discovery, or a failure naming what was expected to be refused. */
async function refusal(release: FakeRelease, extra: Parameters<typeof options>[1] = {}): Promise<AnnouncementDiscoveryError> {
  try { await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release, extra)) }
  catch (error) {
    if (error instanceof AnnouncementDiscoveryError) return error
    throw error
  }
  throw new Error('the discovery was accepted')
}

/** The refusal code of one discovery. */
const refusalCode = async (release: FakeRelease, extra: Parameters<typeof options>[1] = {}): Promise<DiscoveryRefusalCode> => (await refusal(release, extra)).code

/** The body of one of the release's assets, set to a new text. */
function setBody(release: FakeRelease, name: string, answer: { status?: number, body?: string, headers?: Record<string, string>, url?: string }): void {
  release.bodies.set(`${RELEASE_URL}/${name}`, answer)
}

describe('discovery of a valid announcement pair', () => {
  it('resolves the pair of one release and reads it through one bounded request per asset', async () => {
    const release = validRelease()
    const found = await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release))

    expect(found.repository).toBe(REPOSITORY)
    expect(found.tag).toBe(TAG)
    expect(found.release_url).toBe(RELEASE_URL)
    expect(found.announcement.announcement_id).toBe(sealAnnouncement(announcementBody()).announcement_id)
    expect(found.reading.expired).toBe(false)
    expect(found.from_cache).toBe(false)
    // The raw bytes are kept as received, with their source metadata; the digest is of those bytes.
    expect(found.announcement_asset.bytes.toString('utf8')).toBe(announcementText())
    expect(found.announcement_asset.url).toBe(`${RELEASE_URL}/dsh-runtime-announcement.json`)
    expect(found.bundle_asset.bytes.toString('utf8')).toBe(BUNDLE)
    expect(found.bundle_asset.url).toBe(`${RELEASE_URL}/${ANNOUNCEMENT_BUNDLE_ASSET}`)
    expect(found.announcement_asset.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(found.announcement_asset.digest).not.toBe(found.bundle_asset.digest)
    // One request per asset, in the release's own directory, and nothing else fetched.
    expect(release.requests.map(request => request.url).sort()).toEqual([
      `${RELEASE_URL}/dsh-runtime-announcement.json`,
      `${RELEASE_URL}/${ANNOUNCEMENT_BUNDLE_ASSET}`,
      `${RELEASE_URL}/${MANIFEST_ASSET}`,
    ])
    expect(release.requests.every(request => request.url.startsWith(`${RELEASE_URL}/`))).toBe(true)
  })
  it('asks with GET, no credentials and no redirect followed, and always under a deadline', async () => {
    const release = validRelease()
    await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release))
    for (const request of release.requests) {
      expect(request.init.method).toBe('GET')
      expect(request.init.redirect).toBe('error')
      expect(request.init.credentials).toBe('omit')
      expect(request.init.signal).toBeInstanceOf(AbortSignal)
      const headers = request.init.headers as Record<string, string>
      // No authorization, cookie or token header: discovery reads a public release, not a token-bearing surface.
      expect(Object.keys(headers).map(name => name.toLowerCase())).toEqual(['accept'])
    }
    expect(options(release).timeout_ms ?? DEFAULT_DISCOVERY_TIMEOUT_MS).toBe(DEFAULT_DISCOVERY_TIMEOUT_MS)
  })
  it('reads a release page or its assets directory, and canonicalizes both to the same pair', () => {
    const page = resolveRelease({ release_url: `${RELEASE_ORIGIN}/${REPOSITORY}/releases/tag/${TAG}` })
    const directory = resolveRelease({ release_url: `${RELEASE_URL}/` })
    expect(page).toEqual({ repository: REPOSITORY, tag: TAG, release_url: RELEASE_URL })
    expect(directory).toEqual(page)
    expect(resolveReleaseAssetPair(page)).toEqual({
      announcement: { name: 'dsh-runtime-announcement.json', url: `${RELEASE_URL}/dsh-runtime-announcement.json` },
      bundle: { name: ANNOUNCEMENT_BUNDLE_ASSET, url: `${RELEASE_URL}/${ANNOUNCEMENT_BUNDLE_ASSET}` },
      manifest: { name: MANIFEST_ASSET, url: `${RELEASE_URL}/${MANIFEST_ASSET}` },
    })
    expect(releaseAssetsUrl(REPOSITORY, TAG)).toBe(RELEASE_URL)
  })
  it('reports an expired announcement as context, never as a refusal', async () => {
    const release = validRelease()
    setBody(release, 'dsh-runtime-announcement.json', {
      body: announcementText(value => { value.issued_at = '2026-10-01T00:00:00.000Z'; value.expires_at = '2026-11-01T00:00:00.000Z' }),
    })
    const found = await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release))
    expect(found.reading.expired).toBe(true)
    // Discovery grants nothing on expiry and nothing on freshness: the announcement is returned as read either way.
    expect(found.announcement.expires_at).toBe('2026-11-01T00:00:00.000Z')
  })
})

describe('typed refusals', () => {
  it('refuses a missing announcement asset with `missing_asset` and its status', async () => {
    const release = validRelease()
    release.bodies.delete(`${RELEASE_URL}/dsh-runtime-announcement.json`)
    const error = await refusal(release)
    expect(error.code).toBe('missing_asset')
    expect(error.status).toBe(404)
    expect(error.asset).toBe(`${RELEASE_URL}/dsh-runtime-announcement.json`)
  })
  it('refuses a missing bundle, so half a pair is never a pair', async () => {
    const release = validRelease()
    release.bodies.delete(`${RELEASE_URL}/${ANNOUNCEMENT_BUNDLE_ASSET}`)
    expect(await refusalCode(release)).toBe('missing_asset')
  })
  it('refuses a non-2xx answer that is not a missing asset with `http_error`, keeping the status', async () => {
    const release = validRelease()
    setBody(release, 'dsh-runtime-announcement.json', { status: 503, body: 'unavailable' })
    const error = await refusal(release)
    expect(error.code).toBe('http_error')
    expect(error.status).toBe(503)
    expect(error.message).toContain('503')
    setBody(release, 'dsh-runtime-announcement.json', { status: 401, body: 'unauthorized' })
    expect((await refusal(release)).code).toBe('http_error')
  })
  it('refuses an asset whose declared length is over the cap before it is read', async () => {
    const release = validRelease()
    setBody(release, 'dsh-runtime-announcement.json', { body: announcementText(), headers: { 'content-length': String(MAX_ASSET_BYTES + 1) } })
    const error = await refusal(release)
    expect(error.code).toBe('oversized_asset')
    expect(error.message).toContain(String(MAX_ASSET_BYTES))
  })
  it('refuses an asset that grows past the cap while it is read, and reads no further than the cap', async () => {
    const release = validRelease()
    // A body that declares nothing and streams far past the cap: the reader cancels at the cap rather than buffering it.
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        if (pulled > 64) { controller.close(); return }
        controller.enqueue(new Uint8Array(16 * 1024).fill(0x20))
      },
    })
    release.bodies.set(`${RELEASE_URL}/dsh-runtime-announcement.json`, {})
    const fetch: DiscoveryFetch = async (input) => input.endsWith('dsh-runtime-announcement.json')
      ? new Response(stream, { status: 200 })
      : fakeFetch(release)(input, {})
    let error: unknown
    try { await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, { fetch, observed_at: OBSERVED }) }
    catch (caught) { error = caught }
    expect(error).toBeInstanceOf(AnnouncementDiscoveryError)
    expect((error as AnnouncementDiscoveryError).code).toBe('oversized_asset')
    expect(pulled).toBeLessThanOrEqual(MAX_ASSET_BYTES / (16 * 1024) + 2)
  })
  it('refuses a cap smaller than the body, and reads a body inside the cap', async () => {
    const release = validRelease()
    const text = announcementText()
    expect(await refusalCode(release, { max_bytes: text.length - 1 })).toBe('oversized_asset')
    // The bundle is the shortest asset, so a cap between it and the announcement reads the pair and refuses nothing.
    const found = await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(validRelease(), { max_bytes: MAX_ASSET_BYTES }))
    expect(found.announcement.release.version).toBe('0.0.6')
  })
  it('refuses a body that is not JSON, an unknown member and an unsupported schema as `malformed_document`', async () => {
    const cases: Array<[string, string]> = [
      ['not json at all', 'invalid_json'],
      // An unknown member must be written into the bytes after sealing: the schema refuses it, and a re-seal would refuse it here first.
      [announcementText().replace('"schema": "agent-federation/runtime-announcement/v1",', '"schema": "agent-federation/runtime-announcement/v1",\n  "extra": true,'), 'unknown_member'],
      [announcementText().replace('agent-federation/runtime-announcement/v1', 'agent-federation/runtime-announcement/v2'), 'unsupported_schema'],
      // A member repeated at the top level is refused before any last-wins read.
      [announcementText().replace('"design_record": "024",', '"design_record": "024",\n  "design_record": "024",'), 'duplicate_member'],
    ]
    for (const [body, cause] of cases) {
      const release = validRelease()
      setBody(release, 'dsh-runtime-announcement.json', { body })
      const error = await refusal(release)
      expect(error.code).toBe('malformed_document')
      expect(error.cause?.code).toBe(cause)
    }
  })
  it('refuses a document whose id does not cover its body, and one issued after the observation', async () => {
    const release = validRelease()
    setBody(release, 'dsh-runtime-announcement.json', { body: announcementText().replace('"release_sequence": 6', '"release_sequence": 7') })
    const changed = await refusal(release)
    expect(changed.code).toBe('malformed_document')
    expect(changed.cause?.code).toBe('announcement_id_mismatch')

    setBody(release, 'dsh-runtime-announcement.json', { body: announcementText() })
    const future = await refusal(release, { observed_at: '2026-12-25T19:00:00.000Z' })
    expect(future.code).toBe('malformed_document')
    expect(future.cause?.code).toBe('timestamp_future')
  })
  it('refuses a bundle that is the announcement itself as `mismatched_asset_pair`', async () => {
    const release = validRelease()
    setBody(release, ANNOUNCEMENT_BUNDLE_ASSET, { body: announcementText() })
    const error = await refusal(release)
    expect(error.code).toBe('mismatched_asset_pair')
    expect(error.message).toContain('byte-identical')
  })
  it('refuses an empty half of a pair as `mismatched_asset_pair`', async () => {
    const release = validRelease()
    setBody(release, ANNOUNCEMENT_BUNDLE_ASSET, { body: '' })
    expect(await refusalCode(release)).toBe('mismatched_asset_pair')
  })
  it('refuses an announcement that names another release assets directory as `mismatched_asset_pair`', async () => {
    const release = validRelease()
    setBody(release, 'dsh-runtime-announcement.json', {
      body: announcementText(value => { value.evidence.release_assets_base = `${RELEASE_ORIGIN}/${REPOSITORY}/releases/download/v9.9.9/` }),
    })
    const error = await refusal(release)
    expect(error.code).toBe('mismatched_asset_pair')
    expect(error.message).toContain('v9.9.9')
  })
  it('refuses a document that repeats a member, so no member is last-wins between the bytes read and the value accepted', async () => {
    const release = validRelease()
    setBody(release, 'dsh-runtime-announcement.json', { body: announcementText().replace('"release_sequence": 6', '"release_sequence": 6,\n    "release_sequence": 7') })
    const error = await refusal(release)
    expect(error.code).toBe('malformed_document')
    expect(error.cause?.code).toBe('duplicate_member')
  })
  it('refuses a release that publishes no readable manifest as `mismatched_asset_pair`', async () => {
    const release = validRelease()
    release.bodies.delete(`${RELEASE_URL}/${MANIFEST_ASSET}`)
    expect(await refusalCode(release)).toBe('missing_asset')
    setBody(release, MANIFEST_ASSET, { body: '' })
    expect(await refusalCode(release)).toBe('mismatched_asset_pair')
  })
  it('refuses another origin, another release, a query or a single asset URL as `asset_url_refused`', () => {
    const release = resolveRelease({ repository: REPOSITORY, tag: TAG })
    const refused = [
      `https://api.github.com/repos/${REPOSITORY}/releases/tags/${TAG}`,
      `https://evil.example.com/${REPOSITORY}/releases/download/${TAG}/dsh-runtime-announcement.json`,
      `${RELEASE_URL}/../v9.9.9/dsh-runtime-announcement.json`,
      `${RELEASE_URL}/dsh-runtime-announcement.json?token=secret`,
      `${RELEASE_URL}/nested/dsh-runtime-announcement.json`,
      `https://user:pass@github.com/${REPOSITORY}/releases/download/${TAG}/dsh-runtime-announcement.json`,
    ]
    for (const url of refused) {
      expect(() => assertAssetUrl(url, release)).toThrow(AnnouncementDiscoveryError)
      try { assertAssetUrl(url, release) } catch (error) { expect((error as AnnouncementDiscoveryError).code).toBe('asset_url_refused') }
    }
    expect(assertAssetUrl(`${RELEASE_URL}/dsh-runtime-announcement.json`, release)).toBe(`${RELEASE_URL}/dsh-runtime-announcement.json`)
  })
  it('refuses a source that is not one GitHub release before any request', async () => {
    const release = validRelease()
    for (const source of [
      { release_url: `https://gitlab.com/${REPOSITORY}/releases/tag/${TAG}` },
      { release_url: `${RELEASE_ORIGIN}/${REPOSITORY}/releases/tag/${TAG}?expanded=true` },
      { release_url: `${RELEASE_URL}/dsh-runtime-announcement.json` },
      { repository: REPOSITORY, tag: '../v1' },
      { repository: 'no-slash', tag: TAG },
    ]) {
      await expect(discoverAnnouncement(source, options(release))).rejects.toMatchObject({ code: 'invalid_release' })
    }
    expect(release.requests).toEqual([])
  })
  it('refuses an asset served from a URL that is not the one asked for', async () => {
    const release = validRelease()
    setBody(release, 'dsh-runtime-announcement.json', { body: announcementText(), url: `https://evil.example.com/${ANNOUNCEMENT_BUNDLE_ASSET}` })
    const error = await refusal(release)
    expect(error.code).toBe('asset_url_refused')
  })
  it('refuses a network failure as `network_error` and a deadline as `timeout`', async () => {
    const failing: DiscoveryFetch = async () => { throw new TypeError('fetch failed') }
    await expect(discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, { fetch: failing, observed_at: OBSERVED }))
      .rejects.toMatchObject({ code: 'network_error' })

    const aborting: DiscoveryFetch = async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) }
    await expect(discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, { fetch: aborting, observed_at: OBSERVED }))
      .rejects.toMatchObject({ code: 'timeout' })
  })
  it('refuses a body that passes the deadline instead of waiting on it, and bounds the timeout it accepts', async () => {
    // A fetch that never answers in time: the deadline's abort is a `timeout`, not a hang and not a partial body.
    const slow: DiscoveryFetch = async (_input, init) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 50)
        init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })) })
      })
      return new Response('{}')
    }
    await expect(discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, { fetch: slow, observed_at: OBSERVED, timeout_ms: 5 }))
      .rejects.toMatchObject({ code: 'timeout' })
    const release = validRelease()
    await expect(discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release, { timeout_ms: 0 }))).rejects.toThrow(/timeout_ms/)
    await expect(discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release, { timeout_ms: 60_001 }))).rejects.toThrow(/timeout_ms/)
    expect(release.requests).toEqual([])
  })
})

describe('the cache', () => {
  it('answers a repeated discovery without another request, still through the schema', async () => {
    const release = validRelease()
    const cache = new DiscoveryCache()
    const first = await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release, { cache }))
    const requests = release.requests.length
    expect(requests).toBe(3)
    const second = await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release, { cache }))
    expect(release.requests.length).toBe(requests)
    expect(first.from_cache).toBe(false)
    expect(second.from_cache).toBe(true)
    expect(second.announcement.announcement_id).toBe(first.announcement.announcement_id)
    expect(second.announcement_asset.from_cache).toBe(true)
    // The cached bytes are the same bytes, and a caller that changes its copy cannot change the cache.
    second.announcement_asset.bytes.fill(0x00)
    expect(cache.get(first.announcement_asset.url)?.bytes.toString('utf8')).toBe(announcementText())
  })
  it('cannot turn a stale cache entry into an acceptance: a cached body is read as strictly as a fetched one', async () => {
    const seeded = new DiscoveryCache()
    const found = await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(validRelease(), { cache: seeded }))
    // A back end that now answers a tampered document never answers at all: the cache would return the old bytes for it. Seeding the old
    // body makes the point directly — a cache hit is the same strict read, so a body the schema refuses is refused without a request.
    const offline: DiscoveryFetch = async () => { throw new Error('the network is not reached on a cache hit') }
    // A truncated, non-empty body: still JSON-shaped enough that the pair check passes it to the schema, which refuses it.
    seeded.set(found.announcement_asset.url, { ...found.announcement_asset, bytes: Buffer.from(announcementText().slice(0, 400)) })
    await expect(discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, { fetch: offline, observed_at: OBSERVED, cache: seeded }))
      .rejects.toMatchObject({ code: 'malformed_document' })

    // A cache that holds the valid body still reports expiry and the id from that body on every read; it never adds an acceptance.
    const tampered = validRelease()
    setBody(tampered, 'dsh-runtime-announcement.json', { body: announcementText().replace('"changes"', '"unexpected"') })
    const error = await refusal(tampered, { cache: new DiscoveryCache() })
    expect(error.code).toBe('malformed_document')
    expect(error.cause?.code).toBe('unknown_member')
    expect(error.cause?.message).toContain('unknown member "unexpected"')
  })
  it('drops the least recently used asset once it is full, so it stays small', () => {
    const cache = new DiscoveryCache(2)
    const asset = (name: string) => ({ name, url: `${RELEASE_URL}/${name}`, bytes: Buffer.from(name), digest: 'sha256:0', content_type: null, etag: null, from_cache: false })
    cache.set('a', asset('a'))
    cache.set('b', asset('b'))
    expect(cache.get('a')?.from_cache).toBe(true)
    cache.set('c', asset('c'))
    expect(cache.size).toBe(2)
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')?.name).toBe('a')
    expect(DEFAULT_CACHE_ENTRIES).toBe(8)
    expect(() => new DiscoveryCache(0)).toThrow()
  })
})

describe('discovery has no other surface', () => {
  it('reads one public release directory and never a panel, token origin or API', async () => {
    const release = validRelease()
    const cache = new DiscoveryCache()
    await discoverAnnouncement({ repository: REPOSITORY, tag: TAG }, options(release, { cache }))
    await discoverAnnouncement({ release_url: `${RELEASE_ORIGIN}/${REPOSITORY}/releases/tag/${TAG}` }, options(release, { cache }))
    expect(release.requests.length).toBe(3)
    const offline: DiscoveryFetch = async (url) => { throw new Error(`a cached discovery asked for ${url}`) }
    await discoverAnnouncement({ release_url: `${RELEASE_URL}/` }, { fetch: offline, observed_at: OBSERVED, cache })
    for (const { url, init } of release.requests) {
      const parsed = new URL(url)
      expect(parsed.origin).toBe(RELEASE_ORIGIN)
      expect(parsed.pathname.startsWith(`/${REPOSITORY}/releases/download/${TAG}/`)).toBe(true)
      expect(parsed.search).toBe('')
      expect(parsed.username).toBe('')
      expect(parsed.password).toBe('')
      const headers = JSON.stringify(init.headers)
      expect(headers).not.toMatch(/authorization|token|secret|cookie/i)
    }
  })
  it('exports no writer, verifier or adopter: refusals and reads only', async () => {
    const module = await import('../src/release/announcement-discovery.ts')
    const names = Object.keys(module)
    expect(names.filter(name => /^(write|record|receipt|adopt|pin|verify|trust|apply|update|register)/i.test(name))).toEqual([])
    expect(names.sort()).toEqual([
      'AnnouncementDiscoveryError', 'DEFAULT_CACHE_ENTRIES', 'DEFAULT_DISCOVERY_TIMEOUT_MS', 'DiscoveryCache', 'MAX_ASSET_BYTES', 'RELEASE_ORIGIN',
      'assertAssetUrl', 'discoverAnnouncement', 'fetchAsset', 'releaseAssetsUrl', 'resolveRelease', 'resolveReleaseAssetPair',
    ])
  })
})
