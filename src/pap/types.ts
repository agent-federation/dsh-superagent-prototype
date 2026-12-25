/**
 * What one decision-window package is made of (`#216`, `docs/020`): the window's records, the Policy and audit state they were
 * read with, the producer's runtime/release identity, and the closed vocabulary a refusal uses.
 *
 * These are the adapter's own types. They are not the verifier's: the receipt is built here from the verifier's report, and the
 * fields this file names are the ones a person reads, not the RFC's Appendix C document.
 */
import type { PapCheckId } from './format.ts'

/** The name and version this deployment writes as the package's and the claims' producer. */
export const PRODUCER_NAME = 'dsh-superagent' as const
export const PRODUCER_VERSION = '0.1.0' as const
/** The profile id a v0.1 package of this producer declares; it names the producer configuration, not a trust claim. */
export const PROFILE_ID = 'dsh-superagent.decision-window' as const
export const PROFILE_VERSION = '0.1.0' as const
/** The extension namespace holding where the host's own digests are in the package (RFC 4.9: opaque, non-critical data). */
export const EXTENSION_NAME = 'io.dsh-superagent.decision-window' as const
export const EXTENSION_VERSION = '1' as const

/**
 * The window as the decision export returned it: the inclusive `since`/`until` bounds and the raw records in source order. The
 * records are carried as exact source lines, so the package holds bytes the export produced and not a re-encoding of them.
 */
export interface DecisionWindow {
  /** The canonical ISO-8601 UTC instant the window starts at, or `undefined` for an open start. */
  readonly since?: string
  /** The canonical ISO-8601 UTC instant the window ends at, or `undefined` for an open end. */
  readonly until?: string
  /** One entry per non-blank source line, in the export's order. */
  readonly records: readonly string[]
}

/** The Policy the window's Decisions were made under, as this host digests it. Claims, never verification. */
export interface ProducerPolicy {
  /** The Policy version every Decision in the window carries; the package refuses a window that mixes versions. */
  readonly version: string
  /** `sha256:` over the RFC 8785 canonical JSON of the `policy`, `eval` and `sources` settings blocks. */
  readonly digest: string
  /** How the digest was taken, so a reader can recompute it: `jcs(settings:policy+eval+sources)`. */
  readonly basis: string
}

/** The management-audit checkpoint the window was read against, copied as the host's own file records it. */
export interface AuditCheckpoint {
  /** The raw checkpoint line, exactly as the checkpoint file held it. */
  readonly raw: string
  /** The checkpoint's `revision`, when it parses as one. */
  readonly revision?: number
  /** The `seq` of the last record the chain holds under this checkpoint. */
  readonly seq?: number
  /** The chain head `hash` the checkpoint attests. */
  readonly headHash?: string
  /** When the operator signed it. */
  readonly at?: string
}

/** The runtime and release identity: the host that produced the window and, when configured, the release it runs. */
export interface ProducerIdentity {
  /** The deployment's runtime identity, committed as a claim of the package. */
  readonly runtime: RuntimeIdentity
  /** The parsed runtime release manifest (`src/release/manifest.ts`), or `undefined` when the host is not a released image. */
  readonly release?: ReleaseIdentity
}

/** The runtime facts a package declares: no cryptographic identity exists for a DSH process yet (`docs/012`). */
export interface RuntimeIdentity {
  /** `dsh-superagent` version, then the DSH and Node versions the host runs under. */
  readonly producer: { readonly name: string; readonly version: string }
  readonly dsh?: string
  readonly node?: string
  /** The state directory's own last-modified time is not identity; the operator may pin a deployment id instead. */
  readonly deployment?: string
}

/**
 * The subset of `dsh-runtime-release/v1` this package carries as its release identity: the digest fields that name one
 * released build and the facts that let a reader look it up. A copy, not a re-validation; the manifest's reader owns validation.
 */
export interface ReleaseIdentity {
  /** The SHA-256 of the manifest's canonical signed bytes (`manifestSignatureBytes`). */
  readonly manifestDigest: string
  /** The source facts and the image digest the manifest names. */
  readonly facts: {
    readonly releaseVersion?: string
    readonly releaseSequence?: number
    readonly sourceCommit?: string
    readonly sourceRepository?: string
    readonly imageDigest?: string
    readonly publishedAt?: string
  }
}

/**
 * Everything one package needs from the host. `now` is the clock the package's `createdAt` takes; `packageId` is the stable
 * label (RFC 4.4.1: not an identity) the operator chose.
 */
export interface PackageInput {
  readonly packageId: string
  readonly title?: string
  readonly createdAt: string
  readonly window: DecisionWindow
  readonly policy: ProducerPolicy
  readonly checkpoint: AuditCheckpoint
  readonly identity: ProducerIdentity
  /** The host's own digest of the window: the claim the receipt reports next to PAP's package identity. */
  readonly windowDigest: string
}

/** One file of a built package, in the order the verifier reads them (RFC 4.3.4). */
export interface PackageFile {
  /** The package-relative path, with POSIX separators. */
  readonly path: string
  readonly mediaType: string
  readonly bytes: Buffer
  /** The digest the manifest declares for this file, in its class's domain. */
  readonly digest: string
}

/** A built package: the manifest document, its canonical bytes, and every declared file's exact bytes. */
export interface BuiltPackage {
  /** `packageIdentity` = `H("pap.package.v1", JCS(manifest))` (RFC 5.3). */
  readonly packageIdentity: string
  readonly manifest: Record<string, unknown>
  /** The canonical manifest bytes: what a DSSE envelope would sign, and what the package's file holds. */
  readonly manifestBytes: Buffer
  /** Every declared payload file, canonical manifest first is not included here; write these beside the manifest. */
  readonly files: readonly PackageFile[]
  /** The window digest the manifest carries as its producer claim. */
  readonly windowDigest: string
}

/**
 * The closed refusal vocabulary of the adapter. A refusal is a result with a code, never an exception a caller may read as a
 * verification outcome: the package was not verified, and nothing else is implied.
 */
export const REFUSAL_CODES = [
  'window_empty',
  'window_malformed',
  'window_policy_mixed',
  'window_not_ordered',
  'window_digest_mismatch',
  'package_id_invalid',
  'packaged_at_invalid',
  'policy_digest_missing',
  'checkpoint_missing',
  'release_identity_missing',
  'release_identity_malformed',
  'verifier_not_configured',
  'verifier_not_found',
  'verifier_not_executable',
  'verifier_identity_unpinned',
  'verifier_identity_mismatch',
  'verifier_unavailable',
  'verifier_failure',
  'verifier_report_invalid',
  'package_mismatch',
] as const
export type RefusalCode = typeof REFUSAL_CODES[number]

/** A refusal: what was not done, and the one code that says why. */
export interface Refusal {
  readonly code: RefusalCode
  readonly message: string
}

/** One check as the verifier reported it, named by its RFC result rather than reduced to a boolean. */
export interface CheckVerdict {
  readonly checkId: PapCheckId | string
  /** The verifier's outcome for this check, or `NOT_EVALUATED` when it reported none for a declared check. */
  readonly outcome: string
  /** Whether the package declared the check required (RFC 4.4.3). */
  readonly required: boolean
  /** The check's diagnostics, code and severity only: messages are presentation (RFC 5.9). */
  readonly diagnostics: readonly { readonly code: string; readonly severity: string }[]
}

/** What the verifier is, as the receipt names it. */
export interface VerifierIdentity {
  /** The absolute path, the command and the fixed arguments the pinned verifier was run with. */
  readonly command: string
  /** The verifier's own `--version` answer, verbatim lines. */
  readonly version: readonly string[]
  /** `implementationDigest` from `--version`: the verifier build's own identity (RFC 5.8). */
  readonly implementationDigest: string
  /** The file whose bytes were hashed for the artifact digest. */
  readonly artifactPath: string
  /** SHA-256 of those exact bytes, pinned out of band; a mismatch is a closed refusal, never a warning. */
  readonly artifactDigest: string
}

/**
 * The independent-verifier receipt for one window: everything a person needs to see what was verified and what was not. It
 * reports a verification result and its coverage; `verdict: "PASS"` is never a trust, authorization or truth verdict (RFC
 * 6.1–6.2, `docs/020` section "What a PASS proves").
 */
export interface Receipt {
  readonly receiptVersion: '1'
  /** The verifier's own verdict: `PASS`, `FAIL`, `INCOMPLETE`, `UNTRUSTED` or `UNSUPPORTED`; never interpreted as trust. */
  readonly verdict: string
  /** The verifier's exit code, which the report must agree with (RFC 9.7: the report is authoritative, the code is a gate). */
  readonly exitCode: number
  /** One entry per check the package declares, in the package's order (RFC 8.1). No boolean-only verdict exists here. */
  readonly checks: readonly CheckVerdict[]
  readonly package: {
    /** The label the operator chose; not an identity (RFC 4.4.1). */
    readonly id: string
    /** `packageIdentity`, as the verifier computed it; `null` when the verifier could not read a manifest identity. */
    readonly identity: string | null
  }
  readonly verifier: VerifierIdentity
  /** This host's digest of the window and the records it covered; the claim the package carries, repeated for reading. */
  readonly decisionWindow: {
    readonly digest: string
    readonly since: string | null
    readonly until: string | null
    readonly records: number
  }
  /** What the verifier covers and what it does not: `coverage.full` and each dimension's status. */
  readonly coverage: {
    readonly full: boolean
    readonly dimensions: Readonly<Record<string, string>>
    readonly limitations: readonly string[]
  }
  /** The verifier's `evaluatedAt`, and when this host produced the receipt. */
  readonly evaluatedAt: string
  readonly recordedAt: string
  /** The `verificationRecordIdentity` the verifier reported, which names one verification record (RFC 5.9). */
  readonly verificationRecordIdentity: string | null
  /** Optional detached Ed25519 signature over the receipt body, added when a receipt is written. */
  readonly receiptSignature?: {
    readonly algorithm: 'ed25519'
    readonly keyId: string
    readonly publicKey: string
    readonly signature: string
  }
  /** Always this note: a PASS is a mechanical verification result, not a trust or authorization verdict. */
  readonly limits: string
}

/** A verified receipt or a refusal; the two never combine, so a refusal has no verdict to misread. */
export type ReceiptResult = { readonly ok: true; readonly receipt: Receipt } | { readonly ok: false; readonly refusal: Refusal }
