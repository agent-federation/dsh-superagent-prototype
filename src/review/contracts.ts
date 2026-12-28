/**
 * Orchestrator-owned review job contract: the immutable SHA-pinned job an adapter runs, the structured result it
 * returns, and the idempotency key that makes a re-run of the same head replace rather than duplicate a job.
 *
 * This module is contract only: it validates and canonicalizes values, and never runs a review, calls a model or a
 * provider, or reaches GitHub. Execution, evidence collection and posting belong to the adapter and the host gate.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'

/** Validation bounds of the review job contract. */
export const REVIEW_LIMITS = {
  /** `budget.timeoutMs`: one minute at least, one hour at most. */
  timeoutMs: { min: 60_000, max: 3_600_000 },
  /** `budget.maxTokens`: at least one thousand tokens, ten million at most. */
  maxTokens: { min: 1_000, max: 10_000_000 },
  /** `prNumber`: at most GitHub's own upper bound for an issue number. */
  prNumber: { min: 1, max: Number.MAX_SAFE_INTEGER },
  /** Characters kept of each textual snapshot, so a job stays bounded and serializable. */
  text: 100_000,
  /** Characters kept of a model identifier. */
  model: 200,
  /** Characters kept of a path, command or evidence reference. */
  path: 1_000,
} as const

/** Layout of a graph artifact: a prebuilt database (`artifact`) or one the runtime builds from a source root (`build`). */
export const REVIEW_GRAPH_MODES = ['artifact', 'build'] as const
/** Review engines the job contract admits; a deployment wires one of them, and a record names the one that ran. */
export const REVIEW_ENGINES = ['guardian', 'pr-agent'] as const
/** Models of the finder and skeptic passes, or the reasoning effort, that the engine configuration admits. */
export const REVIEW_REASONING_EFFORTS = ['low', 'medium', 'high'] as const
/**
 * The form of a model name: one or more segments of letters, digits, `_` and `-`, separated by a single `/`, `.`, `:` or
 * `@`. It admits a provider-qualified name (`openai/glm-5.3`, `openai/deepseek-v4.1-flash-1017`) and a model path in a
 * provider's own namespace (`huggingface/meta-llama/Llama-3.1`) alike, and it refuses a relative path (`./x`, `a/../b`),
 * an absolute one (`/opt/model`) and any whitespace. The segments are a capture-free subset of what the state file of
 * `CONTRACT_TYPES` names an engine by, so a model this contract accepts is one the file can hold as well.
 */
export const MODEL_IDENTIFIER = /^(?:[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?)(?:[/.:@][A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?)*$/
/** Whether `value` is a model identifier: the form a job's engine records and a provider resolver reads. */
export const isModelIdentifier = (value: string): boolean => value.length > 0 && value.length <= REVIEW_LIMITS.model && MODEL_IDENTIFIER.test(value)

/** Severities, skeptic verdicts and evidence kinds of a finding. */
export const SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const
export const VERDICTS = ['confirmed', 'refuted', 'unclear'] as const
export const EVIDENCE_KINDS = ['reasoning', 'static', 'repro', 'test'] as const

/** Distinct outcomes of a review, so an empty review, a broken parse, a provider failure and a cancelled run never collapse. */
export const REVIEW_OUTCOMES = ['ok', 'findings', 'parse_failed', 'provider_error', 'timeout', 'cancelled', 'graph_missing'] as const
/** Whether the skeptic pass ran: not requested (`off`), ran on every finding (`ok`), ran on some (`partial`) or failed (`failed`). */
export const SKEPTIC_STATUSES = ['off', 'ok', 'partial', 'failed'] as const
/** Engine, graph layout, reasoning effort and outcome unions of the job and result contracts. */
export type ReviewEngineName = (typeof REVIEW_ENGINES)[number]
export type GraphMode = (typeof REVIEW_GRAPH_MODES)[number]
export type ReasoningEffort = (typeof REVIEW_REASONING_EFFORTS)[number]
export type ReviewStatus = (typeof REVIEW_OUTCOMES)[number]
export type SkepticStatus = (typeof SKEPTIC_STATUSES)[number]

const LOWER_HEX_40 = /^[0-9a-f]{40}$/
const OWNER_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/
// GitHub dotfiles (for example `.github/workflows/ci.yml`) are legitimate repository paths.
const REPOSITORY_NAME = /^\.?[A-Za-z0-9_.-]+$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/

/** A field a caller must refuse: the exact property path, the rejected value, and a message that names the rule. */
export interface ReviewFieldError { path: string; message: string; value?: unknown }
/** Result of validating a value against the review contract. */
export type ReviewValidation<T> = { ok: true; value: T } | { ok: false; errors: ReviewFieldError[] }
/** One contract value: its schema, plus the validator and canonical serializer of the same value. */
export interface ReviewContract<T, R = T> {
  /** The schema `validate` runs. */
  schema: z.ZodType<T>
  /** Validates an unknown value and returns the normalized result; invalid input yields every field error, never throws. */
  validate(value: unknown): ReviewValidation<R>
  /** Canonical JSON of a validated value: fixed key order and normalized fields, equal for equal content. */
  serialize(value: R): string
}
/** Severity of one finding; `blocker` stops the review from passing. */
export type ReviewSeverity = 'blocker' | 'major' | 'minor' | 'nit'
/** What the skeptic pass concluded about a finding. */
export type FindingVerdict = 'confirmed' | 'refuted' | 'unclear'
/** How a finding's evidence was obtained; execution evidence (`repro`, `test`) arrives with a later slice. */
export type EvidenceKind = 'reasoning' | 'static' | 'repro' | 'test'
/** One finding the engine reported, anchored to a file and line of the reviewed head. */
export interface ReviewFinding {
  file: string
  /** The anchored line of the reviewed head; null for a finding about the file as a whole. */
  line: number | null
  severity: ReviewSeverity
  category: string
  evidence: string
  problem: string
  fix: string
  confidence: number
  /** The verbatim quote from the diff or file the finding anchors to. */
  anchor?: string | null
  /** What the skeptic pass concluded about the finding. */
  verdict?: FindingVerdict | null
  impactScore?: number | null
  evidenceKind?: EvidenceKind | null
  reproCommand?: string | null
  evidenceRef?: string | null
}
/** Provider and model usage of one review, in the finder/skeptic pair shape of the reviewed contract. */
export interface ReviewResult {
  findings: ReviewFinding[]
  summary?: string
  status: ReviewStatus
  parseFailed: boolean
  /** Findings recovered from a truncated engine response; available for display, never publishable. */
  salvaged?: boolean
  skepticStatus: SkepticStatus
  checkedAspects: string[]
  notChecked: string[]
  model: { finder?: string | null; skeptic?: string | null }
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number }
  durationMs?: number
  reviewFingerprint?: string
  engine?: string
  reasoningEffort?: string | null
  error?: string
}
/** Immutable, SHA-pinned input of one review; no job runs without `headSha`. */
export interface ReviewJob {
  jobId?: string
  repository: string
  prNumber: number
  baseRef: string
  baseSequence?: number
  headSha: string
  diff?: string
  issue?: string
  checks?: string
  graph: { mode: GraphMode; path?: string; sourceRoot?: string }
  engine: { name: ReviewEngineName; version?: string; finderModel?: string; skepticModel?: string; reasoningEffort?: ReasoningEffort }
  budget: { timeoutMs: number; maxTokens: number }
}
/** Idempotency key of a review job: the repository and pull request at one head, under one engine configuration. */
export interface ReviewJobKey { repository: string; prNumber: number; headSha: string; engineFingerprint: string }

const pathText = (rule: string) => z.string().trim().min(1, rule).max(REVIEW_LIMITS.path, rule)
/**
 * Whether a string is a repository-relative POSIX path: no backslash, no NUL, no Windows drive, not rooted, and no
 * empty, '.' or '..' segment. One pass over the segments, so no input makes the check quadratic.
 */
export function isRepositoryPath(value: string): boolean {
  if (value === '' || value.includes('\\') || value.includes('\x00') || /^[A-Za-z]:/.test(value)) return false
  if (value.startsWith('/')) return false
  return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
}
const repositoryPath = (name: string) => z.string().max(REVIEW_LIMITS.path, `${name} must be at most ${REVIEW_LIMITS.path} characters`)
  .refine(value => !value.includes('\\'), { message: `${name} must use forward slashes, not backslashes` })
  .refine(value => !value.startsWith('/') && !/^[A-Za-z]:/.test(value), { message: `${name} must be repository-relative, not absolute` })
  .refine(value => !value.split('/').some(segment => segment === '' || segment === '.' || segment === '..'), { message: `${name} must not contain empty, '.' or '..' segments` })
  .refine(value => isRepositoryPath(value), { message: `${name} must be a repository-relative path` })
const graphPath = (name: 'path' | 'sourceRoot') => pathText(`${name} must be a path inside the review runtime`)
  .refine(value => !value.includes('\\'), { message: `${name} must not contain backslashes; use forward slashes` })
  .refine(value => !value.startsWith('/') && !/^[A-Za-z]:/.test(value), { message: `${name} must be relative, not absolute` })
  .refine(value => !value.split('/').includes('..'), { message: `${name} must not escape its root with '..'` })

/** The graph object before its mode rule: an artifact path, or a source root to build from. */
const ReviewGraphObject = z.strictObject({
  mode: z.enum(REVIEW_GRAPH_MODES),
  path: graphPath('path').optional(),
  sourceRoot: graphPath('sourceRoot').optional(),
})

/** Layout of the symbol graph the engine reads: an artifact path, or a source root the runtime builds the graph from. */
export const ReviewGraphSchema = z.strictObject({
  mode: z.enum(REVIEW_GRAPH_MODES).describe('artifact reads a prebuilt graph database; build produces one from sourceRoot'),
  path: graphPath('path').optional().describe('Graph artifact location, relative to the review runtime'),
  sourceRoot: graphPath('sourceRoot').optional().describe('Source tree to build the graph from, relative to the review runtime'),
}).superRefine((graph: z.infer<typeof ReviewGraphObject>, ctx: z.RefinementCtx) => {
  const artifact = graph.mode === 'artifact'
  if (artifact ? graph.path === undefined : graph.sourceRoot === undefined) {
    ctx.addIssue({ code: 'custom', path: [artifact ? 'path' : 'sourceRoot'], message: artifact ? 'graph.mode=artifact requires path' : 'graph.mode=build requires sourceRoot' })
  }
  if (artifact ? graph.sourceRoot !== undefined : graph.path !== undefined) {
    ctx.addIssue({ code: 'custom', path: [artifact ? 'sourceRoot' : 'path'], message: artifact ? 'graph.mode=artifact must not take sourceRoot' : 'graph.mode=build must not take path' })
  }
})

/** Engine and model selection; the finder and skeptic passes share one reasoning effort. */
export const ReviewEngineSchema = z.strictObject({
  name: z.enum(REVIEW_ENGINES).describe('Review engine that runs the job'),
  version: z.string().trim().min(1, 'version must not be empty').max(REVIEW_LIMITS.model)
    .regex(MODEL_IDENTIFIER, 'version must be an engine version identifier').optional().describe('Engine release or configuration version'),
  finderModel: z.string().trim().min(1, 'finderModel must name a model').max(REVIEW_LIMITS.model).regex(MODEL_IDENTIFIER, 'finderModel must be a model identifier').optional(),
  skepticModel: z.string().trim().min(1, 'skepticModel must name a model').max(REVIEW_LIMITS.model).regex(MODEL_IDENTIFIER, 'skepticModel must be a model identifier').optional(),
  reasoningEffort: z.enum(REVIEW_REASONING_EFFORTS).optional().describe('Reasoning effort both passes run with'),
})

/**
 * The model and effort an engine value names, checked by {@link ReviewEngineSchema} itself rather than by a copy of its
 * rules. The host validates a configured `review.model` with this before a request reads any evidence, so a model the job
 * would reject is one closed `review_model_invalid` sentence at the start of the request, never a contract error after
 * the pull request's diff was read — and never a provider 404 inside the engine.
 */
export function reviewEngineModelProblem(engine: Pick<ReviewJob['engine'], 'finderModel' | 'reasoningEffort'>): string | undefined {
  const finder = engine.finderModel === undefined ? undefined
    : ReviewEngineSchema.shape.finderModel.safeParse(engine.finderModel)
  if (finder !== undefined && !finder.success) return `review.model: ${finder.error.issues.map(issue => issue.message).join('; ')}`
  const effort = engine.reasoningEffort === undefined ? undefined
    : ReviewEngineSchema.shape.reasoningEffort.safeParse(engine.reasoningEffort)
  // The effort is the schema's own enum, so an effort the engine cannot run is refused here and not at run time.
  if (effort !== undefined && !effort.success) return `review.reasoningEffort: ${effort.error.issues.map(issue => issue.message).join('; ')}`
  return undefined
}

/** Hard ceiling of one review: wall-clock timeout and token budget. */
export const ReviewBudgetSchema = z.strictObject({
  timeoutMs: z.number().int('timeoutMs must be an integer').min(REVIEW_LIMITS.timeoutMs.min, `timeoutMs must be at least ${REVIEW_LIMITS.timeoutMs.min}`)
    .max(REVIEW_LIMITS.timeoutMs.max, `timeoutMs must be at most ${REVIEW_LIMITS.timeoutMs.max}`),
  maxTokens: z.number().int('maxTokens must be an integer').min(REVIEW_LIMITS.maxTokens.min, `maxTokens must be at least ${REVIEW_LIMITS.maxTokens.min}`)
    .max(REVIEW_LIMITS.maxTokens.max, `maxTokens must be at most ${REVIEW_LIMITS.maxTokens.max}`),
})

/** What the caller supplies: `jobId` is derived when omitted, and every other field is required. */
export const ReviewJobInputSchema = z.strictObject({
  jobId: z.string().trim().min(1, 'jobId must not be empty').optional(),
  repository: z.string().trim().regex(/^(?:[^/]+\/){1}[^/]+$/, 'repository must be owner/name')
    .refine(value => { const [owner, name] = value.split('/') as [string, string]; return OWNER_NAME.test(owner) && REPOSITORY_NAME.test(name) },
      { message: 'repository must be owner/name with a GitHub-valid owner and name' }),
  prNumber: z.number().int('prNumber must be an integer').min(1, 'prNumber must be a positive pull request number'),
  /** The reviewed commit: the base branch tip the diff applies to. */
  baseRef: z.string().regex(LOWER_HEX_40, 'baseRef must be a 40-character lowercase hex SHA'),
  /** The pull request's monotonic head generation from GitHub; only a strictly newer generation may supersede a job. */
  baseSequence: z.number().int('baseSequence must be an integer').min(0, 'baseSequence must not be negative').optional(),
  /** The reviewed head; required, so a job can never run against a moving reference. */
  headSha: z.string().regex(LOWER_HEX_40, 'headSha must be a 40-character lowercase hex SHA'),
  diff: z.string().max(REVIEW_LIMITS.text).optional().describe('Snapshot of the pull request diff'),
  issue: z.string().max(REVIEW_LIMITS.text).optional().describe('Linked issue or body, as untrusted review data'),
  checks: z.string().max(REVIEW_LIMITS.text).optional().describe('CI summary, as untrusted review data'),
  graph: ReviewGraphSchema,
  engine: ReviewEngineSchema,
  budget: ReviewBudgetSchema,
})

/** A validated, complete review job. */
export const ReviewJobSchema = ReviewJobInputSchema.extend({
  jobId: z.string().trim().min(1, 'jobId must not be empty').describe('Stable id derived from the job key'),
})

/** One finding; `title` is accepted too, because engines report both `title` and `problem`. */
const FindingInputSchema = z.strictObject({
  file: repositoryPath('file'),
  line: z.number().int('line must be an integer').min(1, 'line must be a one-based source line').nullish().describe('null for a file-level finding'),
  severity: z.enum(SEVERITIES),
  category: z.string().trim().min(1, 'category must not be empty').max(100),
  title: z.string().trim().min(1, 'title must not be empty').max(500).optional().describe('Engines report the problem as title'),
  evidence: z.string().trim().min(1, 'evidence must not be empty').max(REVIEW_LIMITS.text),
  problem: z.string().trim().min(1, 'problem must not be empty').max(REVIEW_LIMITS.text).optional(),
  fix: z.string().trim().min(1, 'fix must not be empty').max(REVIEW_LIMITS.text),
  confidence: z.number().int('confidence must be an integer 0-100').min(0).max(100),
  anchor: z.string().max(REVIEW_LIMITS.text).nullish(),
  verdict: z.enum(VERDICTS).nullish(),
  impact_score: z.number().int('impact_score must be an integer 0-10').min(0).max(10).nullish(),
  impactScore: z.number().int('impactScore must be an integer 0-10').min(0).max(10).nullish(),
  evidence_kind: z.enum(EVIDENCE_KINDS).nullish(),
  evidenceKind: z.enum(EVIDENCE_KINDS).nullish(),
  repro_command: z.string().max(REVIEW_LIMITS.path).nullish(),
  reproCommand: z.string().max(REVIEW_LIMITS.path).nullish(),
  evidence_ref: z.string().max(REVIEW_LIMITS.path).nullish(),
  evidenceRef: z.string().max(REVIEW_LIMITS.path).nullish(),
}).superRefine((finding, ctx) => {
  // The body is read as declared: either spelling of a field may be absent or unparsed.
  const raw = finding as unknown as Record<string, unknown>
  if (raw.title === undefined && raw.problem === undefined) ctx.addIssue({ code: 'custom', path: ['problem'], message: 'a finding needs problem or title' })
  // Both spellings of a field may be present only when they agree; neither wins silently.
  const aliases: [string, string][] = [['impactScore', 'impact_score'], ['evidenceKind', 'evidence_kind'], ['reproCommand', 'repro_command'], ['evidenceRef', 'evidence_ref']]
  for (const [canonical, alias] of aliases) {
    const left = raw[canonical]
    const right = raw[alias]
    const present = (value: unknown) => value !== undefined && value !== null
    if (present(left) && present(right) && left !== right) ctx.addIssue({ code: 'custom', path: [canonical], message: `${canonical} and ${alias} disagree` })
  }
})

/** Provider and model usage, accepted as camelCase or in the snake_case shape of an engine's report. */
const UsageInputSchema = z.strictObject({
  prompt_tokens: z.number().int().min(0).optional(),
  completion_tokens: z.number().int().min(0).optional(),
  total_tokens: z.number().int().min(0).optional(),
  promptTokens: z.number().int().min(0).optional(),
  completionTokens: z.number().int().min(0).optional(),
  totalTokens: z.number().int().min(0).optional(),
}).superRefine((usage, ctx) => {
  const prompt = usage.promptTokens ?? usage.prompt_tokens
  const completion = usage.completionTokens ?? usage.completion_tokens
  const total = usage.totalTokens ?? usage.total_tokens
  if (prompt === undefined) ctx.addIssue({ code: 'custom', path: ['promptTokens'], message: 'usage needs prompt tokens' })
  if (completion === undefined) ctx.addIssue({ code: 'custom', path: ['completionTokens'], message: 'usage needs completion tokens' })
  if (usage.promptTokens !== undefined && usage.prompt_tokens !== undefined && usage.promptTokens !== usage.prompt_tokens) {
    ctx.addIssue({ code: 'custom', path: ['promptTokens'], message: 'promptTokens and prompt_tokens disagree' })
  }
  if (usage.completionTokens !== undefined && usage.completion_tokens !== undefined && usage.completionTokens !== usage.completion_tokens) {
    ctx.addIssue({ code: 'custom', path: ['completionTokens'], message: 'completionTokens and completion_tokens disagree' })
  }
  if (usage.totalTokens !== undefined && usage.total_tokens !== undefined && usage.totalTokens !== usage.total_tokens) {
    ctx.addIssue({ code: 'custom', path: ['totalTokens'], message: 'totalTokens and total_tokens disagree' })
  }
  if (prompt !== undefined && completion !== undefined && total !== undefined && total !== prompt + completion) {
    ctx.addIssue({ code: 'custom', path: ['totalTokens'], message: 'usage totalTokens must equal promptTokens + completionTokens' })
  }
})

/** Result fields a caller supplies; legacy snake_case names are accepted for the fields the engine emits that way. */
const ReviewResultInputSchema = z.strictObject({
  findings: z.array(FindingInputSchema),
  summary: z.string().max(20_000).optional(),
  status: z.enum(REVIEW_OUTCOMES),
  parse_failed: z.boolean().optional(),
  parseFailed: z.boolean().optional(),
  // Accepted so the canonical form of a salvaged result, which writes this flag, parses back to the same result.
  salvaged: z.boolean().optional().describe('true when findings were salvaged from a truncated response'),
  skeptic_status: z.enum(SKEPTIC_STATUSES).optional(),
  skepticStatus: z.enum(SKEPTIC_STATUSES).optional(),
  checked_aspects: z.array(z.string().trim().min(1)).optional(),
  checkedAspects: z.array(z.string().trim().min(1)).optional(),
  not_checked: z.array(z.string().trim().min(1)).optional(),
  notChecked: z.array(z.string().trim().min(1)).optional(),
  model: z.strictObject({
    finder: z.string().trim().min(1).max(REVIEW_LIMITS.model).nullish(),
    skeptic: z.string().trim().min(1).max(REVIEW_LIMITS.model).nullish(),
  }),
  usage: UsageInputSchema.optional(),
  duration_ms: z.number().int().min(0).optional(),
  durationMs: z.number().int().min(0).optional(),
  review_fingerprint: z.string().trim().min(1).max(500).optional(),
  reviewFingerprint: z.string().trim().min(1).max(500).optional(),
  engine: z.string().trim().min(1).max(REVIEW_LIMITS.model).optional(),
  reasoningEffort: z.enum(REVIEW_REASONING_EFFORTS).nullish(),
  error: z.string().max(REVIEW_LIMITS.text).optional(),
}).superRefine((result, ctx) => {
  // The outcome must agree with the findings and the parse state; a contradiction is refused, never repaired.
  // Each check reads the raw values, before either spelling of a field can fail to parse, so every issue is reported.
  const raw = result as unknown as Record<string, unknown>
  const findings = Array.isArray(raw.findings) ? raw.findings : []
  const contradict = (path: ReviewPath, message: string) => ctx.addIssue({ code: 'custom', path, message })
  if (findings.length > 0 && raw.status !== 'findings') contradict(['status'], "status must be 'findings' when findings are present")
  if (raw.status === 'findings' && findings.length === 0) contradict(['findings'], "status 'findings' requires at least one finding")
  // Either spelling is an explicit statement, so an explicit false contradicts the outcome on its own.
  if (raw.status === 'parse_failed' && (result.parseFailed === false || result.parse_failed === false)) {
    contradict(['parseFailed'], "status 'parse_failed' contradicts an explicit parseFailed: false")
  }
  if (result.parseFailed === true || result.parse_failed === true) {
    if (raw.status !== 'parse_failed') contradict(['status'], "parseFailed: true requires status 'parse_failed'")
    if (findings.length > 0) contradict(['findings'], 'a parse failure cannot carry findings')
  }
  if (result.parseFailed !== undefined && result.parse_failed !== undefined && result.parseFailed !== result.parse_failed) {
    contradict(['parseFailed'], 'parseFailed and parse_failed disagree')
  }
  // Each alias pair may appear in both spellings only when they agree.
  const pairs: [string, string][] = [['skepticStatus', 'skeptic_status'], ['checkedAspects', 'checked_aspects'], ['notChecked', 'not_checked'],
    ['durationMs', 'duration_ms'], ['reviewFingerprint', 'review_fingerprint']]
  for (const [canonical, alias] of pairs) {
    const left = raw[canonical]
    const right = raw[alias]
    if (left === undefined || right === undefined) continue
    if (JSON.stringify(left) !== JSON.stringify(right)) contradict([canonical], `${canonical} and ${alias} disagree`)
  }
})

/** The finding shape a validated result carries; snake_case input is normalized into it. */
const FindingSchema = z.strictObject({
  file: z.string(), line: z.number().nullable(), severity: z.enum(SEVERITIES), category: z.string(),
  evidence: z.string(), problem: z.string(), fix: z.string(), confidence: z.number(),
  anchor: z.string().nullish(), verdict: z.enum(VERDICTS).nullish(),
  impactScore: z.number().nullish(), evidenceKind: z.enum(EVIDENCE_KINDS).nullish(),
  reproCommand: z.string().nullish(), evidenceRef: z.string().nullish(),
})

/** The normalized result contract. */
export const ReviewResultSchema = z.strictObject({
  findings: z.array(FindingSchema),
  summary: z.string().optional(),
  status: z.enum(REVIEW_OUTCOMES),
  parseFailed: z.boolean(),
  salvaged: z.boolean().optional(),
  skepticStatus: z.enum(SKEPTIC_STATUSES),
  checkedAspects: z.array(z.string()),
  notChecked: z.array(z.string()),
  model: z.strictObject({ finder: z.string().nullish(), skeptic: z.string().nullish() }),
  usage: z.strictObject({ promptTokens: z.number(), completionTokens: z.number(), totalTokens: z.number() }).optional(),
  durationMs: z.number().optional(),
  reviewFingerprint: z.string().optional(),
  engine: z.string().optional(),
  reasoningEffort: z.enum(REVIEW_REASONING_EFFORTS).nullish(),
  error: z.string().optional(),
})

const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
/** Stable order of free-text lists, so equal findings serialize equally regardless of the engine's emission order. */
const sorted = (values: Iterable<string> | undefined): string[] => [...new Set(values ?? [])].sort(byKey)

function issuesOf(error: z.ZodError): ReviewFieldError[] {
  // An unrecognized key is reported where it appears, in its container, rather than at the container.
  // A refinement on an object wraps that object's issues in unionErrors; a refusal names every key it broke.
  const walk = (issues: readonly z.core.$ZodIssue[], prefix: string[]): ReviewFieldError[] => issues.flatMap(issue => {
    if (issue.code === 'invalid_union') return issue.errors.flatMap(nested => walk(nested, prefix))
    const at = [...prefix, ...issue.path.map(String)]
    return [{ path: [...at, ...issue.code === 'unrecognized_keys' ? issue.keys : []].join('.'), message: issue.message }]
  })
  return walk(error.issues, [])
}

/** Turns a schema into the validator and canonical serializer of one contract value. */
function contract<T>(schema: z.ZodType<T>, serialize: (value: T) => string): ReviewContract<T> {
  return {
    schema,
    validate(value: unknown) {
      const parsed = schema.safeParse(value)
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, errors: issuesOf(parsed.error) }
    },
    serialize,
  }
}

/**
 * Validates a review job and returns it with `jobId` settled against the key.
 * @throws a {@link ReviewContractError} listing every field the job breaks.
 */
export function parseReviewJob(value: unknown): ReviewJob {
  const parsed = ReviewJobInputSchema.safeParse(value)
  if (!parsed.success) throw new ReviewContractError('Invalid ReviewJob', issuesOf(parsed.error))
  return completeReviewJob(parsed.data)
}

/**
 * The job with its id settled: a supplied id must already be the one the key derives, so parsing and canonical
 * serialization always agree and a caller cannot pin a job to a foreign id.
 */
function completeReviewJob(input: z.infer<typeof ReviewJobInputSchema>): ReviewJob {
  const derived = reviewJobId(reviewJobKey(input))
  if (input.jobId !== undefined && input.jobId !== derived) {
    throw new ReviewContractError('Invalid ReviewJob', [{ path: 'jobId', message: `jobId must be the id the key derives: ${derived}` }])
  }
  return { ...input, jobId: derived }
}

/** A path of one field in a contract value, as zod reports it. */
type ReviewPath = (string | number)[]

/** A refused contract value: which fields broke which rule, and one sentence combining them. */
export class ReviewContractError extends Error {
  readonly errors: readonly ReviewFieldError[]
  constructor(subject: string, errors: readonly ReviewFieldError[]) {
    super(`${subject}: ${errors.map(error => `${error.path}: ${error.message}`).join('; ')}`)
    this.name = 'ReviewContractError'
    this.errors = errors
  }
}

/** Canonical form of one job: fixed key order, normalized fields and a derived `jobId` when the caller omitted it. */
export function reviewJobCanonical(job: ReviewJob): ReviewJob {
  const graph = job.graph.mode === 'artifact' ? { mode: job.graph.mode, ...job.graph.path === undefined ? {} : { path: job.graph.path } }
    : { mode: job.graph.mode, ...job.graph.sourceRoot === undefined ? {} : { sourceRoot: job.graph.sourceRoot } }
  const engine = { name: job.engine.name, ...job.engine.version === undefined ? {} : { version: job.engine.version },
    ...job.engine.finderModel === undefined ? {} : { finderModel: job.engine.finderModel },
    ...job.engine.skepticModel === undefined ? {} : { skepticModel: job.engine.skepticModel },
    ...job.engine.reasoningEffort === undefined ? {} : { reasoningEffort: job.engine.reasoningEffort } }
  return {
    // A derived id always matches the key, even when the caller passed an older id for the same job.
    jobId: reviewJobId(reviewJobKey(job)),
    repository: job.repository,
    prNumber: job.prNumber,
    baseRef: job.baseRef,
    ...job.baseSequence === undefined ? {} : { baseSequence: job.baseSequence },
    headSha: job.headSha,
    ...job.diff === undefined ? {} : { diff: job.diff },
    ...job.issue === undefined ? {} : { issue: job.issue },
    ...job.checks === undefined ? {} : { checks: job.checks },
    graph,
    engine,
    budget: { timeoutMs: job.budget.timeoutMs, maxTokens: job.budget.maxTokens },
  } as ReviewJob
}

/** Findings in canonical order: file, line, severity, then the whole finding as a tie-break, so equal content serializes equally. */
const orderedFindings = (findings: ReviewFinding[]): ReviewFinding[] => [...findings].sort((a, b) => byKey(`${a.file}\u0000${String(a.line ?? 0).padStart(9, '0')}\u0000${a.severity}`, `${b.file}\u0000${String(b.line ?? 0).padStart(9, '0')}\u0000${b.severity}`) || byKey(JSON.stringify(a), JSON.stringify(b)))

/** Serializes a job as canonical JSON. */
export const reviewJobText = (job: ReviewJob): string => JSON.stringify(reviewJobCanonical(job))
/**
 * Serializes a result as canonical JSON: fixed key order, sorted aspect lists and findings. A canonical text parses back
 * (through {@link parseReviewResult}) to a result with the same canonical text, so a stored review reads back unchanged.
 */
export function reviewResultText(result: ReviewResult): string {
  const ordered = { findings: orderedFindings(result.findings), summary: result.summary, status: result.status, parseFailed: result.parseFailed,
    salvaged: result.salvaged,
    skepticStatus: result.skepticStatus, checkedAspects: sorted(result.checkedAspects), notChecked: sorted(result.notChecked),
    model: { finder: result.model.finder ?? null, skeptic: result.model.skeptic ?? null }, usage: result.usage,
    durationMs: result.durationMs, reviewFingerprint: result.reviewFingerprint, engine: result.engine, reasoningEffort: result.reasoningEffort,
    error: result.error }
  return JSON.stringify(ordered)
}

/** Review job contract; `validate` settles `jobId` against the key, so callers get the complete job. */
export const ReviewJobContract: ReviewContract<z.infer<typeof ReviewJobInputSchema>, ReviewJob> = {
  schema: ReviewJobInputSchema,
  validate(value) {
    const parsed = ReviewJobInputSchema.safeParse(value)
    if (!parsed.success) return { ok: false, errors: issuesOf(parsed.error) }
    try {
      return { ok: true, value: completeReviewJob(parsed.data) }
    } catch (error) {
      return { ok: false, errors: error instanceof ReviewContractError ? [...error.errors] : [{ path: 'jobId', message: String(error) }] }
    }
  },
  serialize: reviewJobText,
}
/** Review result contract; `validate` accepts the engine's report shape and returns the normalized result. */
export const ReviewResultContract: ReviewContract<z.infer<typeof ReviewResultInputSchema>, ReviewResult> = {
  schema: ReviewResultInputSchema,
  validate(value) {
    const parsed = ReviewResultInputSchema.safeParse(value)
    return parsed.success ? { ok: true, value: normalizeReviewResult(parsed.data) } : { ok: false, errors: issuesOf(parsed.error) }
  },
  serialize: reviewResultText,
}

const optional = <T>(value: T | null | undefined): T | null => value ?? null
const normalizedFinding = (finding: z.infer<typeof FindingInputSchema>): ReviewFinding => ({
  file: finding.file, line: finding.line ?? null, severity: finding.severity, category: finding.category,
  evidence: finding.evidence, problem: finding.problem ?? finding.title!, fix: finding.fix, confidence: finding.confidence,
  anchor: optional(finding.anchor), verdict: optional(finding.verdict),
  impactScore: optional(finding.impactScore ?? finding.impact_score), evidenceKind: optional(finding.evidenceKind ?? finding.evidence_kind),
  reproCommand: optional(finding.reproCommand ?? finding.repro_command), evidenceRef: optional(finding.evidenceRef ?? finding.evidence_ref),
})

/** Validates a review result from raw JSON (snake_case or camelCase), returns the normalized result. */
export function parseReviewResult(value: unknown): ReviewResult {
  const parsed = ReviewResultInputSchema.safeParse(value)
  if (!parsed.success) throw new ReviewContractError('Invalid ReviewResult', issuesOf(parsed.error))
  return normalizeReviewResult(parsed.data)
}

/** The normalized result of a parsed engine report: one shape whichever spelling the engine used. */
function normalizeReviewResult(input: z.infer<typeof ReviewResultInputSchema>): ReviewResult {
  const usage = input.usage
  const prompt = usage ? (usage.promptTokens ?? usage.prompt_tokens)! : undefined
  const completion = usage ? (usage.completionTokens ?? usage.completion_tokens)! : undefined
  const result: ReviewResult = {
    findings: input.findings.map(normalizedFinding),
    parseFailed: input.parseFailed ?? input.parse_failed ?? (input.status === 'parse_failed' ? true : false),
    status: input.status,
    skepticStatus: input.skepticStatus ?? input.skeptic_status ?? 'off',
    checkedAspects: sorted(input.checkedAspects ?? input.checked_aspects),
    notChecked: sorted(input.notChecked ?? input.not_checked),
    model: { finder: optional(input.model.finder), skeptic: optional(input.model.skeptic) },
  }
  if (input.summary !== undefined) result.summary = input.summary
  if (prompt !== undefined && completion !== undefined) {
    result.usage = { promptTokens: prompt, completionTokens: completion, totalTokens: usage?.totalTokens ?? usage?.total_tokens ?? prompt + completion }
  }
  const duration = input.durationMs ?? input.duration_ms
  if (duration !== undefined) result.durationMs = duration
  const fingerprint = input.reviewFingerprint ?? input.review_fingerprint
  if (fingerprint !== undefined) result.reviewFingerprint = fingerprint
  if (input.salvaged !== undefined) result.salvaged = input.salvaged
  if (input.engine !== undefined) result.engine = input.engine
  if (input.reasoningEffort !== undefined) result.reasoningEffort = input.reasoningEffort
  if (input.error !== undefined) result.error = input.error
  return result
}

/**
 * The engine fingerprint of the idempotency key: which engine, models and reasoning effort run the review, ignoring
 * fields that do not change what the review produces.
 */
export function reviewEngineFingerprint(engine: ReviewJob['engine']): string {
  // The version is spread in only when it is set: an unversioned job must keep the fingerprint it had before versions
  // existed, or every stored job would move to a new key on upgrade.
  const normalized = JSON.stringify({ name: engine.name, finderModel: engine.finderModel ?? null, skepticModel: engine.skepticModel ?? null,
    reasoningEffort: engine.reasoningEffort ?? null, ...engine.version === undefined ? {} : { version: engine.version } })
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

/**
 * Idempotency key of the job: repository, pull request, the exact reviewed head and the engine fingerprint. The
 * repository and engine name compare case-insensitively; SHA-1 hex compares exactly. The key deliberately omits
 * `baseRef`, `diff`, `graph` and `budget`: re-running the same head under the same engine is one job.
 */
export function reviewJobKey(job: Pick<ReviewJob, 'repository' | 'prNumber' | 'headSha' | 'engine'>): ReviewJobKey {
  return { repository: job.repository.toLowerCase(), prNumber: job.prNumber, headSha: job.headSha,
    engineFingerprint: reviewEngineFingerprint(job.engine) }
}

/** Canonical text of a review job key, the value a store indexes jobs by. */
export const reviewJobKeyText = (key: ReviewJobKey): string =>
  `${key.repository}#${key.prNumber}@${key.headSha}:${key.engineFingerprint}`

/** Stable job id derived from the key: `review-<owner>-<name>-<pr>-<headSha>-<engineFingerprint>`. */
export const reviewJobId = (key: ReviewJobKey): string =>
  `review-${key.repository.replaceAll('/', '-')}-${key.prNumber}-${key.headSha}-${key.engineFingerprint}`

/**
 * Whether a candidate job may replace the current job of the idempotency line (repository, pull request, engine).
 *
 * A different line, or the same head, never supersedes: a re-run of the same head is the same job, so it is joined
 * rather than replaced. Between two heads the pull request's monotonic `baseSequence` decides: only a candidate with
 * a strictly greater sequence displaces the current job, so a stale job completing late cannot cancel the job of a
 * newer head. Without a sequence on both jobs the order is unproven, and neither displaces the other.
 */
export function supersedes(candidate: ReviewJob, current: ReviewJob): boolean {
  const left = reviewJobKey(candidate)
  const right = reviewJobKey(current)
  if (left.repository.toLowerCase() !== right.repository.toLowerCase() || left.prNumber !== right.prNumber) return false
  if (left.engineFingerprint !== right.engineFingerprint || left.headSha === right.headSha) return false
  if (candidate.baseSequence === undefined || current.baseSequence === undefined) return false
  return candidate.baseSequence > current.baseSequence
}

/**
 * Whether a result for the job may still be published as the review of its head: only an `ok` or `findings` outcome
 * whose parse completed, for the head the job pinned, while that head is still the generation the caller vouches for.
 * The check fails closed: a salvaged or failed parse and a job or current state without a `baseSequence` are never
 * publishable, so a partial or stale review cannot post for the pull request.
 */
export function publishable(job: ReviewJob, result: ReviewResult, current: { headSha: string; baseSequence?: number }): boolean {
  if (result.status !== 'ok' && result.status !== 'findings') return false
  // A salvaged or failed parse may post at most for display, never as the review of the head.
  if (result.parseFailed || result.salvaged === true) return false
  if (job.headSha !== current.headSha) return false
  // Fail closed: without the generation on both sides there is no evidence the job is still current.
  return job.baseSequence !== undefined && current.baseSequence !== undefined && job.baseSequence === current.baseSequence
}

/** Severity a Guardian finding carries; Guardian has no separate `nit`. */
export const GUARDIAN_SEVERITIES = ['critical', 'major', 'minor'] as const
/** What Guardian's skeptic pass concluded; `uncertain` is the contract's `unclear`. */
export const GUARDIAN_VERDICTS = ['confirmed', 'refuted', 'uncertain'] as const

/**
 * The finding shape `codegraph-brain` emits (`guardian/findings.py`): `line` is null for a file-level finding, the
 * problem is reported as `title`, and the severity and verdict use Guardian's own words.
 */
export const GuardianFindingSchema = z.looseObject({
  file: z.string(),
  // A line the contract can carry: null for a file-level finding, never zero or negative.
  line: z.number().int().min(1, 'line must be a one-based source line, or null for a file-level finding').nullish(),
  severity: z.enum(GUARDIAN_SEVERITIES),
  category: z.string().optional(),
  title: z.string().optional(),
  problem: z.string().optional(),
  evidence: z.string().optional(),
  fix: z.string().optional(),
  confidence: z.number().optional(),
  anchor: z.string().nullish(),
  verdict: z.enum(GUARDIAN_VERDICTS).nullish(),
  impact_score: z.number().nullish(),
  impactScore: z.number().nullish(),
  evidence_kind: z.string().nullish(),
  repro_command: z.string().nullish(),
  evidence_ref: z.string().nullish(),
})

/**
 * The result `codegraph-brain` emits (`guardian/findings.py`). It carries no `model` or `usage` — those are runner
 * metadata the adapter records separately — and it counts the findings the skeptic judged. A `parse_failed: true`
 * result may still carry findings salvaged from a truncated finder response.
 */
export const GuardianResultSchema = z.looseObject({
  findings: z.array(GuardianFindingSchema),
  summary: z.string().optional(),
  parse_failed: z.boolean().optional(),
  skeptic_status: z.enum(SKEPTIC_STATUSES).optional(),
  skeptic_judged: z.number().int().min(0).optional(),
  skeptic_total: z.number().int().min(0).optional(),
  checked_aspects: z.array(z.string()).optional(),
  not_checked: z.array(z.string()).optional(),
  duration_ms: z.number().optional(),
  review_fingerprint: z.string().optional(),
  engine: z.string().optional(),
  reasoning_effort: z.string().optional(),
})
/** One finding as Guardian emitted it. */
export type GuardianFinding = z.infer<typeof GuardianFindingSchema>
/** A result as Guardian emitted it. */
export type GuardianResult = z.infer<typeof GuardianResultSchema>

/**
 * What the adapter records beside Guardian's result, because the result itself does not carry it: the finder and
 * skeptic models, the token usage, and whether a parse failure was partly salvaged.
 */
export interface GuardianMetadata {
  model?: { finder?: string | null; skeptic?: string | null }
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  salvaged?: boolean
}

/** Guardian's severity and verdict in the contract's words. */
export const GUARDIAN_SEVERITY_MAP: Record<(typeof GUARDIAN_SEVERITIES)[number], ReviewSeverity> =
  { critical: 'blocker', major: 'major', minor: 'minor' }
export const GUARDIAN_VERDICT_MAP: Record<(typeof GUARDIAN_VERDICTS)[number], FindingVerdict> =
  { confirmed: 'confirmed', refuted: 'refuted', uncertain: 'unclear' }

/** A Guardian report reduced to the issues a caller must fix; the vocabulary itself never throws. */
export interface GuardianReport {
  findings: GuardianFinding[]
  parseFailed: boolean
  salvaged: boolean
  result: GuardianResult
  errors: ReviewFieldError[]
}

/**
 * Reads a Guardian report: the vocabulary is mapped, so a valid Guardian result is never rejected for using
 * `critical`, `uncertain` or a null line, and a malformed field is reported once the rest has been mapped.
 */
export function readGuardianResult(value: unknown): GuardianReport {
  const parsed = GuardianResultSchema.safeParse(value)
  const result = parsed.success ? parsed.data : { findings: [] }
  const parseFailed = result.parse_failed === true
  // Guardian's own mark that a truncated response was partly recovered: only when the adapter reports no counter.
  const salvaged = (result.skeptic_judged ?? 0) < (result.skeptic_total ?? 0)
  return { findings: result.findings, parseFailed, salvaged: parseFailed && salvaged, errors: parsed.success ? [] : issuesOf(parsed.error), result }
}

const guardianFinding = (finding: GuardianFinding): ReviewFinding => ({
  file: finding.file,
  line: finding.line ?? null,
  severity: GUARDIAN_SEVERITY_MAP[finding.severity],
  category: finding.category ?? 'general',
  evidence: finding.evidence ?? finding.title ?? finding.problem ?? 'Guardian reported no evidence text',
  problem: finding.problem ?? finding.title ?? 'Guardian reported no problem text',
  fix: finding.fix ?? 'Guardian reported no suggested fix',
  confidence: Math.max(0, Math.min(100, Math.round(finding.confidence ?? 0))),
  ...finding.anchor == null ? {} : { anchor: finding.anchor },
  ...finding.verdict == null ? {} : { verdict: GUARDIAN_VERDICT_MAP[finding.verdict] },
  ...finding.impactScore ?? finding.impact_score == null ? {} : { impactScore: finding.impactScore ?? finding.impact_score },
  ...kindOf(finding.evidence_kind) === undefined ? {} : { evidenceKind: kindOf(finding.evidence_kind)! },
  ...finding.repro_command == null ? {} : { reproCommand: finding.repro_command },
  ...finding.evidence_ref == null ? {} : { evidenceRef: finding.evidence_ref },
})

/** An evidence kind Guardian reported, when the contract knows it. */
const kindOf = (kind: string | null | undefined): EvidenceKind | undefined =>
  kind != null && (EVIDENCE_KINDS as readonly string[]).includes(kind) ? kind as EvidenceKind : undefined

/** A Guardian reasoning effort the contract knows, or undefined. */
const effortOf = (effort: string | undefined): ReasoningEffort | undefined =>
  effort !== undefined && (REVIEW_REASONING_EFFORTS as readonly string[]).includes(effort) ? effort as ReasoningEffort : undefined

/**
 * Maps a Guardian result onto the review contract. Raw Guardian JSON is deliberately not accepted by
 * {@link parseReviewResult}: this is the adapter boundary, and the only place Guardian's words (`critical`, `uncertain`,
 * a null line) become the contract's (`blocker`, `unclear`, no line).
 *
 * A salvaged parse failure keeps its salvaged findings: the status is `findings` when any survived and `parse_failed`
 * when none did, and `summary` names the parse failure, so nothing recovered is discarded.
 * @throws a {@link ReviewContractError} listing every field that could not be mapped.
 */
export function parseGuardianResult(value: unknown, metadata: GuardianMetadata = {}): ReviewResult {
  const report = readGuardianResult(value)
  if (report.errors.length) throw new ReviewContractError('Invalid Guardian result', report.errors)
  if (metadata.salvaged && !report.parseFailed) throw new ReviewContractError('Invalid Guardian result', [{ path: 'salvaged', message: 'a salvaged result reports parse_failed: true' }])
  const salvaged = report.salvaged || metadata.salvaged === true
  const result = report.result
  const usage = metadata.usage
  // The mapping is validated as the contract's own normalized result: the raw-report invariants do not apply here,
  // because a salvaged parse failure is the one outcome that legitimately carries both a flag and findings.
  const mapped: ReviewResult = {
    findings: report.findings.map(guardianFinding),
    summary: salvaged ? 'The guardian response was truncated; the findings below were salvaged from it' : result.summary,
    status: report.parseFailed ? (report.findings.length ? 'findings' : 'parse_failed') : (report.findings.length ? 'findings' : 'ok'),
    parseFailed: report.parseFailed,
    // Salvaged findings stay available for display, but the result records that its parse did not finish.
    salvaged,
    skepticStatus: result.skeptic_status ?? 'off',
    checkedAspects: sorted(result.checked_aspects),
    notChecked: sorted(result.not_checked),
    model: { finder: metadata.model?.finder ?? null, skeptic: metadata.model?.skeptic ?? null },
  }
  const summary = mapped.summary
  if (summary === undefined) delete mapped.summary
  else mapped.summary = summary
  if (usage) mapped.usage = { promptTokens: usage.prompt_tokens ?? 0, completionTokens: usage.completion_tokens ?? 0, totalTokens: usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0) }
  if (result.duration_ms !== undefined) mapped.durationMs = result.duration_ms
  if (result.review_fingerprint !== undefined) mapped.reviewFingerprint = result.review_fingerprint
  if (result.engine !== undefined) mapped.engine = result.engine
  const effort = effortOf(result.reasoning_effort)
  if (effort !== undefined) mapped.reasoningEffort = effort
  const checked = ReviewResultSchema.safeParse(mapped)
  if (!checked.success) throw new ReviewContractError('Invalid Guardian result', issuesOf(checked.error))
  return checked.data as ReviewResult
}
