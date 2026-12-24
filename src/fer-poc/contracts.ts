/**
 * DSH-owned Stage A contracts for the `fer.mvp/0` protocol PoC (fer-poc#56).
 *
 * These schemas are written from the wire shapes the FER M2A runner emits. They are deliberately
 * independent: nothing here imports FER runtime code, schemas or the FER verifier. A schema match
 * means "this is the shape the PoC expects", never "the execution was correct".
 */
import { z } from 'zod'

/** The only envelope version Stage A speaks. */
export const MVP_VERSION = 'fer.mvp/0' as const
/** The only experiment profile Stage A speaks. */
export const MVP_PROFILE = 'synthetic-public-v1' as const

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
export const DigestSchema = z.string().regex(DIGEST_PATTERN, 'Expected sha256:<64 lowercase hex>')
export type Digest = z.infer<typeof DigestSchema>

/** A timestamp the contract treats as parseable ISO 8601; Stage A does not re-encode it. */
export const IsoTimestampSchema = z.string().refine(
  value => Number.isFinite(Date.parse(value)),
  { message: 'Expected a parseable ISO 8601 timestamp' },
)

const AbsolutePathSchema = z.string().regex(/^\//, 'Expected an absolute sandbox path')

/** A content-addressed artifact reference plus the transport fields of the MVP wire. */
export const WireArtifactSchema = z.strictObject({
  id: z.string().trim().min(1).max(256),
  path: AbsolutePathSchema,
  digest: DigestSchema,
  bytes: z.number().int().nonnegative(),
  mediaType: z.string().trim().min(1).max(256),
  encoding: z.literal('base64'),
  data: z.string(),
})
export type WireArtifact = z.infer<typeof WireArtifactSchema>

export const EgressPolicySchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('deny_all') }),
  z.strictObject({ mode: z.literal('allow_all') }),
  z.strictObject({ mode: z.literal('allowlist'), destinations: z.array(z.string().trim().min(1)).min(1) }),
])
export type EgressPolicy = z.infer<typeof EgressPolicySchema>

export const InputRefSchema = z.strictObject({
  id: z.string().trim().min(1).max(256),
  path: AbsolutePathSchema,
  digest: DigestSchema,
  bytes: z.number().int().nonnegative(),
  mediaType: z.string().trim().min(1).max(256),
})
export type InputRef = z.infer<typeof InputRefSchema>

export const ExecutionLimitsSchema = z.strictObject({
  ttlSeconds: z.number().int().min(60).max(86_400),
  commandTimeoutSeconds: z.number().int().min(1).max(86_400),
  maxOutputBytes: z.number().int().min(1).max(64 * 1024 * 1024),
})

export const ExecutionPlacementSchema = z.strictObject({
  slug: z.string().trim().min(1).max(64).optional(),
  providers: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
})
export type ExecutionPlacement = z.infer<typeof ExecutionPlacementSchema>

/** The v0.1 task envelope nested inside `fer.mvp/0`; only the Stage A fields are required. */
export const ExecutionRequestSchema = z.strictObject({
  ferVersion: z.literal('0.1'),
  executionId: z.string().trim().min(1).max(128),
  taskId: z.string().trim().min(1).max(128),
  policyVersion: z.string().trim().min(1).max(128),
  inputs: z.array(InputRefSchema).min(1).max(16),
  command: z.string().min(1).max(64 * 1024),
  cwd: AbsolutePathSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  image: z.string().trim().min(1).max(512).optional(),
  limits: ExecutionLimitsSchema,
  egress: EgressPolicySchema,
  placement: ExecutionPlacementSchema.optional(),
  expectedOutput: z.strictObject({
    paths: z.array(AbsolutePathSchema).max(16).optional(),
    schema: z.string().trim().min(1).max(128).optional(),
  }).optional(),
})
export type ExecutionRequest = z.infer<typeof ExecutionRequestSchema>

export const InputDataSchema = z.strictObject({
  id: z.string().trim().min(1).max(256),
  encoding: z.literal('base64'),
  data: z.string(),
})

/** The complete `fer.mvp/0` execute frame Stage A builds. */
export const MvpRequestSchema = z.strictObject({
  mvpVersion: z.literal(MVP_VERSION),
  kind: z.literal('execute'),
  request: ExecutionRequestSchema,
  experiment: z.strictObject({
    profile: z.literal(MVP_PROFILE),
    provider: z.string().trim().min(1).max(64),
  }),
  inputData: z.array(InputDataSchema).min(1).max(16),
})
export type MvpRequest = z.infer<typeof MvpRequestSchema>

/** A run id safe to use as one path segment: no separators, no `..`, bounded length. */
export const StageARunIdSchema = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  'A run id may contain only letters, digits, dot, underscore and hyphen, and must start with a letter or digit',
)

/** The host-owned Stage A Ticket. It is not a production DSH Ticket and grants nothing. */
export const PocTicketSchema = z.strictObject({
  schemaVersion: z.literal(1),
  ticketId: z.string().trim().min(1).max(128),
  createdAt: IsoTimestampSchema,
  executionId: z.string().trim().min(1).max(128),
  taskId: z.string().trim().min(1).max(128),
  requestDigest: DigestSchema,
})
export type PocTicket = z.infer<typeof PocTicketSchema>

export const AdapterStatusSchema = z.strictObject({
  state: z.enum(['provisioning', 'running', 'completed', 'failed', 'timed_out', 'cancelled']),
  startedAt: IsoTimestampSchema.optional(),
  endedAt: IsoTimestampSchema.optional(),
  endReason: z.string().max(512).optional(),
  cost: z.strictObject({
    estimatedMicroUsd: z.number().int().nonnegative(),
    hourlyMicroUsd: z.number().int().nonnegative().optional(),
    rateCardVersion: z.string().trim().min(1).max(64).optional(),
  }).optional(),
  attempts: z.array(z.unknown()).max(16).optional(),
})
export type AdapterStatus = z.infer<typeof AdapterStatusSchema>

/** Teardown outcome, kept separate from the workload outcome at every level. */
export const TerminationResultSchema = z.discriminatedUnion('cleanup', [
  z.strictObject({
    cleanup: z.literal('confirmed'),
    basis: z.literal('provider-destroyed'),
    providerState: AdapterStatusSchema,
  }),
  z.strictObject({
    cleanup: z.literal('unknown'),
    basis: z.enum(['ambiguous-404', 'no-response']),
    detail: z.string().min(1).max(1000),
  }),
  z.strictObject({
    cleanup: z.literal('failed'),
    basis: z.enum(['provider-refused', 'operation-failed']),
    detail: z.string().min(1).max(1000),
  }),
])
export type TerminationResult = z.infer<typeof TerminationResultSchema>

export const WorkloadResultSchema = z.strictObject({
  status: z.enum(['completed', 'failed', 'timed_out', 'cancelled']),
  exitCode: z.number().int().optional(),
  startedAt: IsoTimestampSchema.optional(),
  endedAt: IsoTimestampSchema.optional(),
  durationMs: z.number().int().nonnegative(),
})
export type WorkloadResult = z.infer<typeof WorkloadResultSchema>

export const MvpUsageSchema = z.strictObject({
  commandDurationMs: z.number().int().nonnegative(),
  wallMs: z.number().int().nonnegative(),
  outputBytes: z.number().int().nonnegative(),
  providerCostMicroUsd: z.number().int().nonnegative().optional(),
  costSource: z.enum(['provider', 'unavailable']),
})
export type MvpUsage = z.infer<typeof MvpUsageSchema>

/** The nested v0.1 receipt: the fields Stage A binds and checks. Unknown fields stay rejected. */
export const ExecutionReceiptSchema = z.strictObject({
  ferVersion: z.literal('0.1'),
  executionId: z.string().trim().min(1).max(128),
  taskId: z.string().trim().min(1).max(128),
  status: z.enum(['completed', 'failed', 'timed_out', 'cancelled']),
  provider: z.string().trim().min(1).max(64),
  slug: z.string().trim().min(1).max(128),
  providerExecutionId: z.string().trim().min(1).max(256),
  createdAt: IsoTimestampSchema,
  startedAt: IsoTimestampSchema.optional(),
  endedAt: IsoTimestampSchema.optional(),
  endReason: z.string().max(512).optional(),
  exitCode: z.number().int().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  egress: EgressPolicySchema,
  inputDigests: z.record(z.string(), DigestSchema),
  outputs: z.array(z.strictObject({
    id: z.string().trim().min(1).max(256),
    path: AbsolutePathSchema,
    digest: DigestSchema,
    bytes: z.number().int().nonnegative(),
    mediaType: z.string().trim().min(1).max(256),
  })).max(64),
  cost: z.strictObject({
    estimatedMicroUsd: z.number().int().nonnegative(),
    hourlyMicroUsd: z.number().int().nonnegative().optional(),
    rateCardVersion: z.string().trim().min(1).max(64).optional(),
  }).optional(),
  attempts: z.array(z.unknown()).max(16).optional(),
  producerClaims: z.strictObject({
    checkerId: z.string().trim().min(1).max(128),
    checkerVersion: z.string().trim().min(1).max(64),
    claims: z.array(z.strictObject({
      checkId: z.string().regex(/^fer\.claim\.[a-z0-9-]+$/),
      outcome: z.enum(['PASS', 'FAIL', 'UNSUPPORTED', 'NOT_EVALUATED']),
      detail: z.string().max(1000).optional(),
    })).max(32),
  }),
  limitations: z.array(z.string().max(512)).max(32).optional(),
})
export type ExecutionReceipt = z.infer<typeof ExecutionReceiptSchema>

export const ExecutionIdentitySchema = z.strictObject({
  adapterId: z.string().trim().min(1).max(64),
  backendProvider: z.string().trim().min(1).max(64),
  placement: ExecutionPlacementSchema,
})

/** The FER verification report: stored as evidence, never an input to the DSH decision. */
export const FerReportSchema = z.strictObject({
  ferVersion: z.literal('0.1'),
  executionId: z.string().min(1),
  verdict: z.enum(['PASS', 'FAIL', 'INCOMPLETE']),
  checks: z.array(z.strictObject({
    id: z.string().min(1),
    outcome: z.enum(['PASS', 'FAIL', 'NOT_EVALUATED']),
    detail: z.string().optional(),
  })),
  limitations: z.array(z.strictObject({ code: z.string().min(1), detail: z.string() })),
})
export type FerReport = z.infer<typeof FerReportSchema>

export const MvpReceiptSchema = z.strictObject({
  mvpVersion: z.literal(MVP_VERSION),
  requestDigest: DigestSchema,
  identity: ExecutionIdentitySchema,
  execution: ExecutionReceiptSchema,
  workload: WorkloadResultSchema,
  termination: TerminationResultSchema,
  usage: MvpUsageSchema,
})
export type MvpReceipt = z.infer<typeof MvpReceiptSchema>

export const MvpResultSchema = z.strictObject({
  mvpVersion: z.literal(MVP_VERSION),
  kind: z.literal('result'),
  executionId: z.string().trim().min(1).max(128),
  requestDigest: DigestSchema,
  receipt: MvpReceiptSchema,
  report: FerReportSchema,
  artifacts: z.array(WireArtifactSchema).max(64),
})
export type MvpResult = z.infer<typeof MvpResultSchema>

export const MvpErrorSchema = z.strictObject({
  mvpVersion: z.literal(MVP_VERSION),
  kind: z.literal('error'),
  executionId: z.string().trim().min(1).max(128).optional(),
  requestDigest: DigestSchema.optional(),
  code: z.string().trim().min(1).max(128),
  message: z.string().min(1).max(4000),
  partial: z.strictObject({
    receipt: MvpReceiptSchema.optional(),
    report: FerReportSchema.optional(),
    artifacts: z.array(WireArtifactSchema).max(64).optional(),
    /** Additive FER hint for a completed-but-uncollected execution; never an ACCEPT input. */
    reconcile: z.strictObject({
      supported: z.boolean(),
      reason: z.string().min(1).max(1000),
      providerExecutionId: z.string().min(1).max(256).optional(),
      retentionUntil: IsoTimestampSchema.optional(),
    }).optional(),
  }).optional(),
  lifecycle: z.strictObject({
    phase: z.enum(['creating', 'created', 'running', 'completed', 'failed', 'cleanup_unknown', 'reconciled']),
    cleanup: z.enum(['cleanup_pending', 'cleanup_confirmed', 'cleanup_unknown', 'cleanup_failed']),
  }).optional(),
})
export type MvpError = z.infer<typeof MvpErrorSchema>

export const MvpResponseSchema = z.discriminatedUnion('kind', [MvpResultSchema, MvpErrorSchema])
export type MvpResponse = z.infer<typeof MvpResponseSchema>

/** One validator check with its outcome and a bounded explanation. */
export const ValidationCheckSchema = z.strictObject({
  id: z.string().min(1),
  outcome: z.enum(['PASS', 'FAIL', 'NOT_EVALUATED']),
  detail: z.string().max(2000).optional(),
})
export type ValidationCheck = z.infer<typeof ValidationCheckSchema>

export const VERDICTS = ['ACCEPT', 'REJECT', 'INCOMPLETE'] as const
export type Verdict = (typeof VERDICTS)[number]

/** The independent DSH decision record written after validation. */
/** One probe assertion against one destination: expectation, observation and outcome. */
export const IsolationCheckSchema = z.strictObject({
  destination: z.string().trim().min(1).max(256),
  expect: z.string().trim().min(1).max(64),
  observed: z.string().trim().min(1).max(256),
  outcome: z.enum(['PASS', 'FAIL', 'NOT_EVALUATED']),
})
export type IsolationCheck = z.infer<typeof IsolationCheckSchema>

/**
 * Network isolation is recorded separately from the execution verdict.
 *
 * `verified` needs an attested teardown, which no Stage C provider supplies, so Stage C reports
 * `unverified` (not probed / all denied but teardown reported) or `failed` (a destination was
 * reachable). The verdict rule never derives execution success from this block.
 */
export const IsolationSchema = z.strictObject({
  status: z.enum(['verified', 'unverified', 'failed']),
  basis: z.strictObject({
    egress: z.enum(['denied', 'reachable', 'not_probed']),
    teardown: z.enum(['attested', 'reported', 'unknown']),
  }),
  checks: z.array(IsolationCheckSchema).max(32),
  reasons: z.array(z.string().max(1000)).max(16),
})
export type Isolation = z.infer<typeof IsolationSchema>

/** Artifact collection is recorded separately from the workload outcome. */
export const CollectionSchema = z.strictObject({
  status: z.enum(['collected', 'none', 'failed', 'not_evaluated']),
  artifactCount: z.number().int().nonnegative().optional(),
  attempts: z.number().int().nonnegative().optional(),
  expectedArtifacts: z.number().int().nonnegative().optional(),
  lastError: z.string().max(1000).optional(),
  reconcile: z.strictObject({
    supported: z.boolean(),
    reason: z.string().min(1).max(1000),
  }).optional(),
})
export type Collection = z.infer<typeof CollectionSchema>

export const PocDecisionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: z.string().trim().min(1).max(128),
  ticketId: z.string().trim().min(1).max(128),
  executionId: z.string().trim().min(1).max(128),
  requestDigest: DigestSchema,
  verdict: z.enum(VERDICTS),
  checks: z.array(ValidationCheckSchema).min(1),
  validator: z.strictObject({
    sessionId: z.string().trim().min(1).max(128),
    contextId: z.string().trim().min(1).max(128),
  }),
  evidence: z.strictObject({
    manifestDigest: DigestSchema,
    requestDigest: DigestSchema,
    responseDigest: DigestSchema,
  }),
  /** The FER report's verdict, recorded as evidence; it is never an input to `verdict`. */
  ferReportVerdict: z.enum(['PASS', 'FAIL', 'INCOMPLETE']).optional(),
  /** Required: Stage C has no signer, so the only legitimate value is null. */
  signedBy: z.string().trim().min(1).max(256).nullable(),
  isolation: IsolationSchema,
  collection: CollectionSchema,
  limitations: z.array(z.string().max(1000)).max(32),
  createdAt: IsoTimestampSchema,
})
export type PocDecision = z.infer<typeof PocDecisionSchema>

/** Strict standard base64 with padding, as the MVP profile requires. */
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Decode standard base64, rejecting the URL-safe alphabet, whitespace and non-canonical padding. */
export function decodeStrictBase64(text: string): Uint8Array {
  if (!BASE64_PATTERN.test(text)) throw new Error('Expected standard base64 with padding')
  const decoded = Buffer.from(text, 'base64')
  if (decoded.toString('base64') !== text) throw new Error('Base64 is not canonical')
  // A view over the Buffer's bytes, not an element-by-element copy.
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
}
