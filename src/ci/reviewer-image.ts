/**
 * The review-engine runner image's release identity and digest allowlist (`docs/design/reviewer-runtime-container.md`,
 * phase 2; #257).
 *
 * The image is published only by `.github/workflows/review-image.yml`, only from `main`, signed keyless by that workflow's
 * GitHub OIDC identity, and described by a provenance attestation. This module is the policy side of that: it reads the
 * checked-in allowlist (`ops/reviewer-image.digests.json`), reads the one reference a launcher holds, and answers three
 * questions without Docker, cosign or a network:
 *
 *   1. which image reference a launcher must run (a repository and a digest; never a tag, never `latest`);
 *   2. which `cosign verify` / `cosign verify-attestation` arguments match the allowlist's expected identity;
 *   3. whether the reference the launcher holds is the digest an allowlisted entry names, with no active entry refused.
 *
 * The reader is fail-closed in the same way the action-pin guard is (#199): a field it does not understand, a digest it
 * cannot check, an identity outside this repository's release workflow at `main`, or no entry at all is a refusal with a
 * sentence, never a value a launcher could use. The allowlist is checked in and changed by a reviewed pull request — the
 * release workflow prints the entry to add and never writes this file.
 */

/** The image the release workflow publishes, and the only repository an entry may name. */
export const REVIEWER_IMAGE_REPOSITORY = 'ghcr.io/agent-federation/review-engine-runner'
/** The workflow file whose keyless certificate identity is the only signing identity an entry may name. */
export const REVIEWER_IMAGE_WORKFLOW = '.github/workflows/review-image.yml'
/** The ref the workflow's keyless certificate must name: a release of the image is a push to this branch or a tag. */
export const REVIEWER_IMAGE_REF = 'refs/heads/main'
/** The registry the image is published to. */
export const REVIEWER_IMAGE_REGISTRY = 'ghcr.io'
/** The OIDC issuer GitHub Actions mints the keyless certificate from. */
export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com'
/** The attestation predicate types the image must carry: build provenance (SLSA v1) and its SBOM. */
export const REVIEWER_IMAGE_ATTESTATION_TYPES = ['https://slsa.dev/provenance/v1', 'https://spdx.dev/Document'] as const
/** The allowlist's schema name, so a file for another policy is refused rather than misread. */
export const REVIEWER_IMAGE_ALLOWLIST_KIND = 'reviewer-image.digests/1'
/** The repository this policy was written for; the fallback owner of the expected signing identity. */
export const REVIEWER_IMAGE_DEFAULT_REPOSITORY = 'agent-federation/dsh-superagent-prototype'
/** A digest: `sha256:` and exactly 64 lowercase hex characters. Nothing else is a digest. */
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
/** A repository name: lowercase path segments, the shape GHCR accepts. */
const REPOSITORY_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/

/** One allowlisted image: the repository and digest a launcher pins, its expected signing identity, and the commit. */
export interface ReviewerImageEntry {
  /** The allowlist's own identifier for the entry, unique in the file; the launcher and the runbook name it. */
  id: string
  /** `active` entries are launchable; `retired` entries are kept for the history and rollback, and are not launchable. */
  status: 'active' | 'retired'
  /** The image repository, exactly {@link REVIEWER_IMAGE_REPOSITORY}. */
  repository: string
  /** The manifest digest, `sha256:` and 64 lowercase hex characters. */
  digest: string
  /** The keyless certificate identity: `https://github.com/<repository>/<workflow>@refs/heads/main`. */
  signingIdentity: string
  /** The OIDC issuer of that identity, exactly {@link GITHUB_OIDC_ISSUER}. */
  oidcIssuer: string
  /** The full commit SHA the image was built from; the only source a provenance attestation may name. */
  sourceRevision: string
  /** The workflow run that built and signed it, for the audit trail the runbook asks an operator to record. */
  workflowRun: { runId: string; runAttempt: string }
  /** Where the entry came from, in free text: the pull request that added it, or why it was retired or rolled back. */
  note: string
}

/** The whole allowlist file. */
export interface ReviewerImageAllowlist {
  kind: typeof REVIEWER_IMAGE_ALLOWLIST_KIND
  imageRepository: string
  signingIdentity: string
  oidcIssuer: string
  entries: ReviewerImageEntry[]
}

/** The pinned reference a launcher runs: a repository and a digest, never a tag. */
export interface ReviewerImageReference {
  repository: string
  digest: string
}

/** A refusal, with the sentence a person can act on and the allowlist entry it concerns (`null` when it concerns the file). */
export class ReviewerImagePolicyError extends Error {
  readonly entry: string | null
  constructor(message: string, entry: string | null = null) {
    super(message)
    this.name = 'ReviewerImagePolicyError'
    this.entry = entry
  }
}

/** What the allowlist says for one requested reference, or why it says nothing. */
export type ReviewerImageDecision =
  | { allowed: true; entry: ReviewerImageEntry; reference: string }
  | { allowed: false; reason: string }

/**
 * The expected identity of this repository's release workflow: what a keyless certificate must carry. The ref is part of
 * the identity, so a signature made by another workflow, another repository or a pull request's ref never matches.
 */
export function reviewerImageSigningIdentity(repository: string): string {
  return `https://github.com/${repository}/${REVIEWER_IMAGE_WORKFLOW}@${REVIEWER_IMAGE_REF}`
}

/**
 * The repository the allowlist expects. It is read from the environment rather than from the file so a file cannot
 * broaden its own identity: `GITHUB_REPOSITORY` when GitHub Actions sets it, else `DSH_REVIEWER_IMAGE_REPOSITORY` (what a
 * test or an offline launcher sets), else {@link REVIEWER_IMAGE_DEFAULT_REPOSITORY}. A fork that publishes its own image
 * names itself; it never inherits another repository's identity silently.
 */
export function reviewerImageRepository(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.GITHUB_REPOSITORY ?? env.DSH_REVIEWER_IMAGE_REPOSITORY
  if (named === undefined || named.length === 0) return REVIEWER_IMAGE_DEFAULT_REPOSITORY
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(named) || /\.\./.test(named))
    throw new ReviewerImagePolicyError(`${named} is not an owner/name repository`)
  return named
}

/**
 * Parses one image reference into a repository and digest, and refuses every form that is not a digest.
 *
 * The refusals are the phase-2 rule of the design: "no `latest` is a launchable reference". A tag — `:latest`, `:v1.2.3`, or
 * a digest *and* a tag — resolves to whatever the tag names at pull time, which may be a different image than the digest the
 * allowlist verified; it is therefore not a reference this policy accepts at all, even when its digest is allowlisted. A
 * launcher that verified one digest and ran a tag would defeat the whole allowlist, so the tag form never reaches the
 * launcher.
 */
export function parseReviewerImageReference(reference: string): ReviewerImageReference {
  const text = reference.trim()
  if (text.length === 0)
    throw new ReviewerImagePolicyError('the image reference is empty: the policy needs <repository>@sha256:<digest>')
  if (text.includes('://') || text.startsWith('docker:'))
    throw new ReviewerImagePolicyError(`${text} is a URL or a transport prefix, not an image reference: the policy reads <repository>@sha256:<digest>`)
  const at = text.lastIndexOf('@')
  if (at < 0) {
    const colon = text.lastIndexOf(':')
    if (colon > text.lastIndexOf('/')) {
      const tag = text.slice(colon + 1)
      throw new ReviewerImagePolicyError(`${text} is tagged ${JSON.stringify(tag)} and names no digest: a tag is not a launchable reference, ` +
        'and `latest` is refused in every form. Use <repository>@sha256:<digest>')
    }
    throw new ReviewerImagePolicyError(`${text} names no digest: a launchable reference is <repository>@sha256:<digest>`)
  }
  const repository = text.slice(0, at)
  const digest = text.slice(at + 1)
  if (!DIGEST_PATTERN.test(digest))
    throw new ReviewerImagePolicyError(`${text} does not end in a sha256 digest (sha256: and 64 lowercase hex characters)`)
  if (!REPOSITORY_PATTERN.test(repository))
    throw new ReviewerImagePolicyError(`${text} names no repository this policy can read before @`)
  return { repository, digest }
}

/** The reference a launcher runs for a parsed reference: repository and digest, in the one form GHCR accepts. */
export function reviewerImageReferenceText(reference: ReviewerImageReference): string {
  return `${reference.repository}@${reference.digest}`
}

/** Reads one field of an entry as a non-empty string, naming the entry when it is not one. */
function text(entry: Record<string, unknown>, field: string, id: string): string {
  const value = entry[field]
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new ReviewerImagePolicyError(`allowlist entry ${id || '(unnamed)'} has no ${field}: every entry names it`, id || null)
  return value
}

/**
 * Parses and validates the allowlist. Every entry is checked against the module's constants and its own fields: another
 * `kind`, another repository, another workflow or ref, another issuer, a tag or a non-`sha256` digest, a duplicate `id` or
 * digest refuses the whole file, because a partial read of a policy file is not a policy. A file with no entries is valid
 * and admits nothing — exactly what "no image has been released yet" means.
 */
export function parseReviewerImageAllowlist(value: unknown, repository: string = reviewerImageRepository()): ReviewerImageAllowlist {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new ReviewerImagePolicyError('the digest allowlist is not a JSON object')
  const object = value as Record<string, unknown>
  if (object.kind !== REVIEWER_IMAGE_ALLOWLIST_KIND)
    throw new ReviewerImagePolicyError(`the digest allowlist kind is ${JSON.stringify(object.kind)}, not ${REVIEWER_IMAGE_ALLOWLIST_KIND}`)
  if (object.imageRepository !== REVIEWER_IMAGE_REPOSITORY)
    throw new ReviewerImagePolicyError(`the digest allowlist names ${JSON.stringify(object.imageRepository)}; the review-engine image is ${REVIEWER_IMAGE_REPOSITORY}`)
  const expectedIdentity = reviewerImageSigningIdentity(repository)
  if (object.signingIdentity !== expectedIdentity)
    throw new ReviewerImagePolicyError(`the digest allowlist's signingIdentity is ${JSON.stringify(object.signingIdentity)}; ${repository}'s ${REVIEWER_IMAGE_WORKFLOW} on ${REVIEWER_IMAGE_REF} signs as ${expectedIdentity}`)
  if (object.oidcIssuer !== GITHUB_OIDC_ISSUER)
    throw new ReviewerImagePolicyError(`the digest allowlist's oidcIssuer is ${JSON.stringify(object.oidcIssuer)}, not ${GITHUB_OIDC_ISSUER}`)
  if (!Array.isArray(object.entries)) throw new ReviewerImagePolicyError('the digest allowlist has no entries array')
  const entries: ReviewerImageEntry[] = []
  const ids = new Set<string>()
  const digests = new Set<string>()
  for (const candidate of object.entries) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate))
      throw new ReviewerImagePolicyError('a digest allowlist entry is not a JSON object')
    const entry = candidate as Record<string, unknown>
    const id = text(entry, 'id', '')
    if (ids.has(id)) throw new ReviewerImagePolicyError(`two allowlist entries have the id ${id}`, id)
    ids.add(id)
    const status = text(entry, 'status', id)
    if (status !== 'active' && status !== 'retired')
      throw new ReviewerImagePolicyError(`allowlist entry ${id} has status ${JSON.stringify(status)}; it is active or retired`, id)
    const entryRepository = text(entry, 'repository', id)
    if (entryRepository !== REVIEWER_IMAGE_REPOSITORY)
      throw new ReviewerImagePolicyError(`allowlist entry ${id} names ${entryRepository}; the review-engine image is ${REVIEWER_IMAGE_REPOSITORY}`, id)
    const digest = text(entry, 'digest', id)
    if (!DIGEST_PATTERN.test(digest))
      throw new ReviewerImagePolicyError(`allowlist entry ${id} has the digest ${JSON.stringify(digest)}; it is sha256: and 64 lowercase hex characters`, id)
    if (digests.has(digest)) throw new ReviewerImagePolicyError(`two allowlist entries name the digest ${digest}`, id)
    digests.add(digest)
    const signingIdentity = text(entry, 'signingIdentity', id)
    if (signingIdentity !== expectedIdentity)
      throw new ReviewerImagePolicyError(`allowlist entry ${id} expects the signing identity ${signingIdentity}; ${repository}'s ${REVIEWER_IMAGE_WORKFLOW} on ${REVIEWER_IMAGE_REF} is ${expectedIdentity}`, id)
    const oidcIssuer = text(entry, 'oidcIssuer', id)
    if (oidcIssuer !== GITHUB_OIDC_ISSUER)
      throw new ReviewerImagePolicyError(`allowlist entry ${id} expects the issuer ${oidcIssuer}, not ${GITHUB_OIDC_ISSUER}`, id)
    const sourceRevision = text(entry, 'sourceRevision', id)
    if (!/^[0-9a-f]{40}$/.test(sourceRevision))
      throw new ReviewerImagePolicyError(`allowlist entry ${id} has sourceRevision ${JSON.stringify(sourceRevision)}; it is the full 40-character commit SHA the image was built from`, id)
    const run = entry.workflowRun
    if (typeof run !== 'object' || run === null || Array.isArray(run))
      throw new ReviewerImagePolicyError(`allowlist entry ${id} has no workflowRun { runId, runAttempt }`, id)
    const runRecord = run as Record<string, unknown>
    const runId = text(runRecord, 'runId', id)
    const runAttempt = text(runRecord, 'runAttempt', id)
    if (!/^[1-9][0-9]*$/.test(runId) || !/^[1-9][0-9]*$/.test(runAttempt))
      throw new ReviewerImagePolicyError(`allowlist entry ${id} has workflowRun ${runId}.${runAttempt}; runId and runAttempt are positive integers`, id)
    entries.push({ id, status, repository: entryRepository, digest, signingIdentity, oidcIssuer, sourceRevision,
      workflowRun: { runId, runAttempt }, note: typeof entry.note === 'string' ? entry.note : '' })
  }
  return { kind: REVIEWER_IMAGE_ALLOWLIST_KIND, imageRepository: REVIEWER_IMAGE_REPOSITORY,
    signingIdentity: expectedIdentity, oidcIssuer: GITHUB_OIDC_ISSUER, entries }
}

/**
 * The `cosign verify` arguments that pin an entry's expected identity. These are the only identity arguments a launcher
 * may use: the issuer alone would accept any GitHub workflow in any repository, and no identity policy at all would accept
 * any keyless signer.
 */
export function cosignVerifyArguments(entry: Pick<ReviewerImageEntry, 'signingIdentity' | 'oidcIssuer'>, reference: string): {
  command: 'verify'
  args: string[]
} {
  return { command: 'verify', args: ['verify', '--certificate-identity', entry.signingIdentity,
    '--certificate-oidc-issuer', entry.oidcIssuer, reference] }
}

/** The `cosign verify-attestation` arguments for one predicate type, pinned to the same identity. */
export function cosignVerifyAttestationArguments(entry: Pick<ReviewerImageEntry, 'signingIdentity' | 'oidcIssuer'>, type: string,
  reference: string): { command: 'verify-attestation'; type: string; args: string[] } {
  if (!(REVIEWER_IMAGE_ATTESTATION_TYPES as readonly string[]).includes(type))
    throw new ReviewerImagePolicyError(`${type} is not one of the image's attestation types (${REVIEWER_IMAGE_ATTESTATION_TYPES.join(', ')})`)
  return { command: 'verify-attestation', type, args: ['verify-attestation', '--type', type,
    '--certificate-identity', entry.signingIdentity, '--certificate-oidc-issuer', entry.oidcIssuer, reference] }
}

/**
 * Decides whether the reference a launcher holds is the one an active allowlist entry names.
 *
 * The reference is parsed first, so a tag, `latest` or a malformed digest is refused before any entry is read; an unlisted
 * digest is refused; a digest that appears only as a `retired` entry is refused and says so, because "it used to be
 * allowed" is exactly the rollback case an operator must not re-enable by accident. Several active entries are legal — an
 * old and a new image during a bump — and the decision names the one that matched.
 */
export function decideReviewerImage(allowlist: ReviewerImageAllowlist, reference: string): ReviewerImageDecision {
  let parsed: ReviewerImageReference
  try {
    parsed = parseReviewerImageReference(reference)
  } catch (error) {
    if (error instanceof ReviewerImagePolicyError) return { allowed: false, reason: error.message }
    throw error
  }
  if (parsed.repository !== allowlist.imageRepository)
    return { allowed: false, reason: `${parsed.repository} is not the review-engine image repository ${allowlist.imageRepository}` }
  const match = allowlist.entries.find(entry => entry.digest === parsed.digest)
  if (match === undefined)
    return { allowed: false, reason: `${reviewerImageReferenceText(parsed)} is not in the digest allowlist: only a digest a reviewed pull request added is launchable` }
  if (match.status !== 'active')
    return { allowed: false, reason: `${reviewerImageReferenceText(parsed)} is allowlist entry ${match.id}, which is ${match.status}: a retired digest is not launchable` }
  return { allowed: true, entry: match, reference: reviewerImageReferenceText(parsed) }
}

/**
 * The entry a release workflow offers an operator to add: the manifest it just built, its source commit and its run. It is
 * a suggestion for a reviewed pull request, never a write; the workflow prints it and a person adds it to
 * `ops/reviewer-image.digests.json`.
 */
export function reviewerImageAllowlistEntry(options: { digest: string; sourceRevision: string; workflowRunId: string;
  workflowRunAttempt: string; repository?: string }): ReviewerImageEntry {
  const sourceRevision = options.sourceRevision.trim()
  if (!DIGEST_PATTERN.test(options.digest))
    throw new ReviewerImagePolicyError(`the digest ${JSON.stringify(options.digest)} is not sha256: and 64 lowercase hex characters`)
  if (!/^[0-9a-f]{40}$/.test(sourceRevision))
    throw new ReviewerImagePolicyError(`the source revision ${JSON.stringify(options.sourceRevision)} is not a 40-character commit SHA`)
  if (!/^[1-9][0-9]*$/.test(options.workflowRunId) || !/^[1-9][0-9]*$/.test(options.workflowRunAttempt))
    throw new ReviewerImagePolicyError('the workflow run id and attempt are positive integers')
  return {
    id: `review-engine-runner-${sourceRevision.slice(0, 12)}`,
    status: 'active',
    repository: REVIEWER_IMAGE_REPOSITORY,
    digest: options.digest,
    signingIdentity: reviewerImageSigningIdentity(options.repository ?? reviewerImageRepository()),
    oidcIssuer: GITHUB_OIDC_ISSUER,
    sourceRevision,
    workflowRun: { runId: options.workflowRunId, runAttempt: options.workflowRunAttempt },
    note: `Built and signed by ${REVIEWER_IMAGE_WORKFLOW} for ${sourceRevision.slice(0, 12)} from run ${options.workflowRunId}.${options.workflowRunAttempt}.`,
  }
}
