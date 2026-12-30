/** GitHub source kind definition, notification and repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, liveTicket, threadKey, type Thread, type Ticket } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { GithubAccountsSchema } from '../deployment.ts'
import { CliError, validItems, type Commands, type Tally } from '../infra/commands.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, githubThreadContext, includedResponse, pullChecksConditional, remainingRateLimit, type CiCache } from './github-read.ts'
import { branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, githubAddress, githubRefId, issueTrigger, IssueSchema, mentions, parseGithubThread, pullTrigger, SOURCE }
  from './github-trigger.ts'
import { githubLink, sendGithub } from './github-channel.ts'
import type { GithubComment, GithubIssue, PullRef } from './github-trigger.ts'
import { CommitSchema, commitTime, regretFact, revertReferences } from './github-regret.ts'
import { BRANCH_LISTING_MS, BranchListings, baseCloneOf, branchVisible, observePull, openPullsOn, pullRef, pullsOf, readPull, repositoryOf,
  type Pull } from './github-pull.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { DEFAULT_WEBHOOK_PORT, KEEPER_INTERVAL_MS, keepDeliveries, takeWake, WEBHOOK_HEALTH, type WakeFamily, type WakeHint } from './github-webhook.ts'
// What a wake leaves behind when it finds nothing, and the rounds it retries (#369): kept with the Source's polling state.
import { emptyWakes, followWake, wakeDetail, type WakeFindings, type WakeTrail } from './github-wake.ts'
import type { SourceRegistry } from './registry.ts'
import { ingressLoaded } from './github-webhook-ingress.ts'
import { KV, type Key } from '../kv.ts'
import { bounded, cursorAt, pause, POLL_CONCURRENCY, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import type { FieldSpec, Localized, SourceKind } from './kind.ts'
import { z } from 'zod'

export { commentTrigger, type GithubComment } from './github-trigger.ts'
/** A notification of the agent account; `subject.url` is the API address of its Issue or PR. */
const NotificationSchema = z.looseObject({
  repository: z.looseObject({ full_name: z.string() }), subject: z.looseObject({ url: z.string().nullish() }),
  updated_at: z.string().nullish(),
})

/** Every default of the `webhooks` block, so a stored settings value never lacks a field. */
export const WEBHOOK_BLOCK_DEFAULTS = { enabled: false, port: DEFAULT_WEBHOOK_PORT, path: '/github/webhook', secretRef: 'GITHUB_WEBHOOK_SECRET',
  secretPreviousRef: '', secretPreviousUntil: '' }
/**
 * The `webhooks` block of the GitHub Source settings. A GitHub App webhook secret is a credential the deployment sets;
 * settings carry its reference only, never its value (docs/018-github-webhooks.md).
 */
export const WebhookBlockSchema = z.object({
  enabled: z.boolean().default(false),
  /** Fixed loopback port: 1024-65535, 0 refused. */
  port: z.number().int().min(1024).max(65535).default(DEFAULT_WEBHOOK_PORT),
  path: z.string().startsWith('/').max(200).default('/github/webhook'),
  secretRef: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128).default('GITHUB_WEBHOOK_SECRET'),
  secretPreviousRef: z.string().regex(/^$|^[A-Za-z_][A-Za-z0-9_]*$/).max(128).default(''),
  secretPreviousUntil: z.string().default(''),
  dropOverlap: z.boolean().optional(),
  appId: z.number().int().positive().optional(),
  installationId: z.number().int().positive().optional(),
}).superRefine((value, issue) => {
  if (value.enabled && (!value.appId || !value.installationId))
    issue.addIssue({ code: 'custom', message: 'An enabled webhook ingress needs appId and installationId', path: ['enabled'] })
  if (value.secretPreviousRef && value.secretRef === value.secretPreviousRef)
    issue.addIssue({ code: 'custom', message: 'The current and previous webhook secrets must differ', path: ['secretPreviousRef'] })
  if (value.secretPreviousRef && !value.secretPreviousUntil)
    issue.addIssue({ code: 'custom', message: 'A previous webhook secret needs the instant its rotation grace ends', path: ['secretPreviousRef'] })
})
export type WebhookBlock = z.infer<typeof WebhookBlockSchema>
/** The `webhooks` block a binding admits with: the stored block, whose optional ids a binding requires. */
export type GithubWebhookSettings = WebhookBlock & { secretPreviousUntil: string }
/** The admission settings one delivery is checked against; the ingress core consumes them as plain data. */
export interface WebhookAdmission {
  /** Secret slots in verification order; an empty slot admits nothing. */
  secrets: { name: 'secretRef' | 'secretPreviousRef'; value: string | undefined }[]
  appId: number
  installationId: number
  /** `owner/name` in repository mode, the owner in organization mode; empty when neither is set. */
  scope: string
  organization: boolean
  admitted(full: string): boolean
}
/**
 * Reads the admission settings of the GitHub Source from its stored configuration: the `webhooks` block's ids and
 * secret references plus the resolved secret values, and the Source's own repository or organization scope evaluated
 * with the poller's admission rule, so the ingress can never admit a delivery the poller does not watch.
 */
export function webhookAdmission(sources: Pick<SourceRegistry, 'instance'>,
  values: Partial<Record<'secretRef' | 'secretPreviousRef', string>> = {}): WebhookAdmission {
  const stored = (sources.instance('github')?.config ?? {}) as Record<string, unknown>
  const webhooks = (stored.webhooks ?? {}) as Record<string, unknown>
  const text = (value: unknown): string => typeof value === 'string' ? value : ''
  const positive = (value: unknown): number => typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0
  const rows = (value: unknown): { repository: string }[] => Array.isArray(value)
    ? value.flatMap(row => typeof row === 'object' && row !== null && typeof (row as { repository?: unknown }).repository === 'string'
      ? [{ repository: (row as { repository: string }).repository }] : []) : []
  const repository = text(stored.repository)
  const organization = text(stored.organization)
  return {
    secrets: (['secretRef', 'secretPreviousRef'] as const).map(name => ({ name, value: values[name] })),
    appId: positive(webhooks.appId),
    installationId: positive(webhooks.installationId),
    scope: repository || organization,
    organization: !!organization && !repository,
    // In organization mode every delivery's repository must pass the same allow/deny lists the poller applies; the
    // organization's own name proves only the owner, never that this repository is one the Source reads.
    admitted: full => repositoryAdmitted(full, { repositories: rows(stored.repositories), excludedRepositories: rows(stored.excludedRepositories) }),
  }
}

/** The fields the panel form shows for the `webhooks` block of the GitHub Source. */
const l = (zh: string, en: string): Localized => ({ zh, en })
export const WEBHOOK_FIELDS: FieldSpec[] = [
  { key: 'enabled', type: 'switch', label: l('Webhook 入口', 'Webhook ingress'),
    hint: l('打开后，GitHub App 的投递在这里校验并唤醒轮询；还要求启用 github-webhook 插件行，保存后重启 dsh-superagent。轮询始终是唯一的读取方。', 'Once on, GitHub App deliveries are verified here and wake polling; the github-webhook plugin row must be active too, and saving restarts dsh-superagent. Polling stays the only reader.') },
  { key: 'port', type: 'number', min: 1024, max: 65535, advanced: true, label: l('回环端口', 'Loopback port'),
    hint: l('固定端口，只监听 127.0.0.1；端口被占用时入口报错，轮询不受影响。', 'A fixed port, bound on 127.0.0.1 only; when it is taken the ingress reports an error and polling is unaffected.') },
  { key: 'path', type: 'text', pattern: '/[A-Za-z0-9/_-]*', advanced: true, label: l('投递路径', 'Delivery path') },
  { key: 'secretRef', type: 'text', label: l('密钥引用', 'Secret reference'),
    hint: l('凭据引用名，不是密钥本身；未设置时入口不启动。', 'A credential reference name, never the secret; while it is unset the ingress does not start.') },
  { key: 'secretPreviousRef', type: 'text', advanced: true, label: l('上一个密钥引用', 'Previous secret reference'),
    hint: l('轮换时保留 24 小时，两个密钥都能校验投递；提前清除要显式确认。', 'Kept for 24 hours during a rotation, when both secrets verify deliveries; clearing it early needs an explicit acknowledgement.') },
  { key: 'appId', type: 'number', min: 1, max: 999999999, label: l('GitHub App ID', 'GitHub App ID') },
  { key: 'installationId', type: 'number', min: 1, max: 999999999, label: l('安装 ID', 'Installation ID'),
    hint: l('投递必须来自这个 App 的这个安装，仓库或组织范围也必须在监听范围内。', 'A delivery must come from this installation of this App, and its repository or owner must be within the watched scope.') },
]

/** The GitHub Source's settings, its `webhooks` block included. */
const GithubConfigSchema = GithubAccountsSchema.extend({
  // The webhook ingress's block: credential references and the App identity, never a secret value (docs/018). The
  // ingress module reads it with `webhookSettings`; this schema is the only place its shape is validated on save.
  webhooks: z.lazy(() => WebhookBlockSchema).default(() => WEBHOOK_BLOCK_DEFAULTS),
  /**
   * The webhook secret's reference at the top level of the Source settings, which GitHub's own webhook setup asks for.
   * A save that changes it is a rotation: the previous reference moves into the block's previous slot with its grace.
   */
  secretRef: z.string().regex(/^$|^[A-Za-z_][A-Za-z0-9_]*$/).default(''),
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false), observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
  // Issue/PR labels that admit an unaddressed (non-mention) Issue or PR from the observed streams; empty means the filter is off.
  labels: z.array(z.object({ label: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict())
    .default([{ label: 'ready-for-agent' }, { label: 'agent-ready' }]),
  // Organization-mode notification admission filters: `repositories` is an allow-list (empty means the whole organization)
  // and `excludedRepositories` a deny-list that wins over it; both are ignored in repository mode (docs/009).
  repositories: z.array(z.object({ repository: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/name') })
    .strict()).default([]),
  excludedRepositories: z.array(z.object({ repository: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/name') })
    .strict()).default([]) }).strict()
export type GithubConfig = z.infer<typeof GithubConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
/** True when a repository passes the organization-mode allow/deny filters; deny-list entries win over allow-list entries. */
export function repositoryAdmitted(full: string, config: { repositories: readonly { repository: string }[]; excludedRepositories: readonly { repository: string }[] }): boolean {
  if (config.excludedRepositories.some(row => sameName(row.repository, full))) return false
  return !config.repositories.length || config.repositories.some(row => sameName(row.repository, full))
}
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
export const githubKind: SourceKind<GithubConfig> = {
  kind: SOURCE,
  title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '智能体的 GitHub 账号；接收仓库里发给它的通知、已订阅 Issue 与 PR 的讨论、CI 状态变化和 PR 合并关闭。', en: 'The agent\'s GitHub accounts; receives notifications to it in the repository, discussion on subscribed Issues and PRs, CI changes, and PR merge or close.' },
  schema: GithubConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', label: { zh: '监听的仓库', en: 'Repository' },
      hint: { zh: '写作 owner/name。与组织互斥；仓库模式接收这个仓库的通知和讨论；保存时检查智能体账号能否推送到它，然后重启 dsh-superagent。', en: 'Written owner/name. Mutually exclusive with Organization; repository mode receives this repository\'s notifications and discussion; saving checks that the agent account can push to it, then restarts dsh-superagent.' } },
    { key: 'organization', type: 'text', pattern: '[A-Za-z0-9_.-]+', label: { zh: '监听的组织', en: 'Organization' },
      hint: { zh: '写作 owner。组织模式接收这个组织任何仓库里发给智能体的通知，以及带准入标签的 Issue，并跟随它参与的讨论；保存时检查智能体账号能读到组织，然后重启 dsh-superagent。', en: 'Written owner. Organization mode receives the agent\'s notifications in every repository of this owner and Issues carrying an admission label, and follows the discussions it takes part in; saving checks that the agent account can read the organization, then restarts dsh-superagent.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitHub CLI', en: 'Agent GitHub CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。保存时检查它登录的账号能否推送到仓库，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as gh. Saving checks that this account can push to the repository, then restarts dsh-superagent.' } },
    ...WEBHOOK_FIELDS.filter(field => field.advanced).map(field => ({ ...field, key: `webhooks.${field.key}` })),
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' }, hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'labels', type: 'rows', label: { zh: '接收这些标签的 Issue/PR', en: 'Accept Issues/PRs with these labels' },
      hint: { zh: '从“接收仓库里的新 Issue/PR”流和组织 Issue 流里，只接收带有其中任一标签、且没有 @ 智能体的 Issue/PR。带 needs-human 的 Issue 不接收。留空则不过滤。@ 智能体的请求始终接收。', en: 'From the new-Issue/PR streams and the organization issue stream, only receive unaddressed Issues/PRs carrying one of these labels. Issues labelled needs-human are not admitted. Empty means no filter; a mention of the agent is always received.' },
      columns: [{ key: 'label', type: 'text', label: { zh: '标签', en: 'Label' }, pattern: '[A-Za-z0-9_.-]+' }] },
    ...WEBHOOK_FIELDS.filter(field => !field.advanced).map(field => ({ ...field, key: `webhooks.${field.key}` })),
    { key: 'repositories', type: 'rows', label: { zh: '只接收这些仓库', en: 'Only receive these repositories' },
      hint: { zh: '组织模式下只接收名单里仓库的通知和 Issue；留空表示整个组织。只过滤新通知和新 Issue，不影响智能体已参与的讨论和工单。仓库模式忽略此项。', en: 'In organization mode, only receive notifications and Issues from repositories on this list; empty means the whole organization. Filters new notifications and Issues only and does not affect discussions or tickets the agent already takes part in. Ignored in repository mode.' },
      columns: [{ key: 'repository', type: 'text', label: { zh: '仓库', en: 'Repository' }, pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+' }] },
    { key: 'excludedRepositories', type: 'rows', label: { zh: '不接收这些仓库', en: 'Exclude these repositories' },
      hint: { zh: '组织模式下不接收名单里仓库的通知和 Issue，优先于上面的名单。只过滤新通知和新 Issue，不影响智能体已参与的讨论和工单。仓库模式忽略此项。', en: 'In organization mode, do not receive notifications or Issues from repositories on this list; takes precedence over the list above. Filters new notifications and Issues only and does not affect discussions or tickets the agent already takes part in. Ignored in repository mode.' },
      columns: [{ key: 'repository', type: 'text', label: { zh: '仓库', en: 'Repository' }, pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+' }] }],
  // What the Source observes across the repository it receives in full; elsewhere, only what addresses the agent.
  // Organization mode also observes Issues because its issue stream admits them by label (docs/009).
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && (config[OBSERVED[row]] || (row === 'issues' && !!config.organization)), ...row ? { row } : {} }
  },
  // The Webhook entry belongs to the ingress, and the Source reports it only to say the ingress does not run here: a profile
  // that loads the ingress row leaves the entry to it (#333).
  health: () => ['github', WEBHOOK_HEALTH],
  channel: { send: sendGithub, link: githubLink },
  threadContext: githubThreadContext,
  // A page URL or a qualified `owner/name#12` names its Issue or PR in any repository; a bare `#12` or `12` names Thread 12
  // of the configured repository only.
  find: (query, settings) => {
    const url = /github\.com\/([^/]+)\/([^/]+)\/(?:pull|issues)\/(\d+)/.exec(query.trim())
    const qualified = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(query.trim())
    const number = url?.[3] ?? qualified?.[2] ?? /^#?(\d+)$/.exec(query.trim())?.[1]
    const repository = url ? `${url[1]}/${url[2]}` : (qualified?.[1]
      ?? GithubConfigSchema.partial().parse(settings.sources[SOURCE]?.config ?? {}).repository) || undefined
    return { threads: number && repository ? [threadKey({ source: SOURCE, id: githubRefId(repository, Number(number)) })] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitHub 账号', en: 'GitHub accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the repository on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GithubConfigSchema.partial().parse(stored)
      const observed = (id: Scope) => !!config[OBSERVED[id]] || (id === 'issues' && !!config.organization)
      const note = (id: Scope) => observed(id)
        ? id === 'issues' && config.organization && config.labels?.length ? { zh: '标签', en: 'Labels' } : { zh: '全部', en: 'All' }
        : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(id),
        cells: { listedUnaddressed: observed(id), unlistedAddressed: true, unlistedUnaddressed: observed(id) } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '这个来源监听的仓库，owner/name。智能体在这里开的 PR，分支最后一段是 DSH_SUPERAGENT_NAME 时（例如 agent/$DSH_SUPERAGENT_NAME）会关联到工单', en: 'The repository this Source watches, as owner/name. A PR the agent opens here from a branch whose last path segment is DSH_SUPERAGENT_NAME (for example agent/$DSH_SUPERAGENT_NAME) binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 GitHub 账号；gh 以它登录，除自动合并外的 GitHub 操作都用 gh，不用其他账号或凭据', en: 'The agent\'s GitHub account. gh is signed in to it; use gh for every GitHub operation except auto-merge, and never another account or credential' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 GitHub 来的时为空', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on GitHub' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '接下工单的 PR 的 head 引用 refs/pull/<编号>/head；不是 PR 时为空', en: 'Head ref refs/pull/<number>/head of the PR that started the ticket; empty when it was not a PR' } },
    ],
    values: ({ deployment, trigger }) => {
      const ref = trigger?.threads[0]?.source === SOURCE ? parseGithubThread(trigger.threads[0].id) : undefined
      const number = ref?.number ?? 0
      return { DSH_SUPERAGENT_GITHUB_REPOSITORY: ref?.repository ?? deployment.repository, DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login, DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply, DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '' }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment ? {
    cli: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` },
  } : {},
}
export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(githubKind), 'github: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, githubKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('github', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** True when an error is GitHub's rate-limit response (HTTP 403 with a rate-limit message). */
function rateLimited(error: unknown): boolean {
  return error instanceof CliError && error.code === 403 && /rate limit/i.test(error.message)
}
/** Remaining GitHub requests below which the watcher doubles its round intervals to guard the account budget. */
export const BUDGET_GUARD_THRESHOLD = 500
/** Multiplier applied to the round interval while the budget guard is active. */
export const BUDGET_GUARD_FACTOR = 2
/** How far back the first revert-commit scan of a repository reaches when no cursor is stored yet (24 hours). */
export const REVERT_BOOTSTRAP_LOOKBACK_MS = 24 * 60 * 60_000
/** True once `failures` consecutive polls fail, or when a poll hit the rate limit; the latter is loud on the first hit, not after three. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  if (rateLimited(error)) return health('error', 'rateLimit', { error: String(error) })
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
/**
 * Delay before a round a delivery wakes, while it waits for this polling round to end: the source is busy, and the wake
 * only brings the next round forward, so it must not start a second one beside this one.
 */
export const WAKE_SETTLE_MS = 1000
/** How often the sleeper checks the wake flag: the flag is one KV read, so the poller wakes within this window. */
export const WAKE_POLL_MS = 250
/**
 * Reports the Webhook entry for a profile where the ingress does not run: the row is not loaded, so nothing binds and
 * nothing else will ever report the entry, and `absent` says so without reading as a fault or as pending (#333).
 * While the ingress runs it owns the entry and this reports nothing, and a context that does not own the entry at all
 * (such as the Feishu Source's, in a test that drives a round through it) is left alone rather than made to throw.
 */
export function reportIngress(ctx: SourceContext): void {
  if (ingressLoaded(ctx)) return
  try { ctx.report(WEBHOOK_HEALTH, health('absent', 'sourceAbsent', { row: WEBHOOK_ROW })) } catch (error) {
    if (!String(error).includes(`no health entry ${WEBHOOK_HEALTH}`)) throw error
  }
}
/** The plugin row that binds the ingress: while this profile does not load it, the Webhook entry is `absent`. */
export const WEBHOOK_ROW = 'dsh-superagent-github-webhook'
/**
 * The GitHub poll loop: one round, then a sleep a webhook wake can cut short. After a wake the loop follows it with its
 * retry rounds, and whatever wakes it the loop keeps its periodic round (#369): a lost or late delivery leaves a gap in
 * the wake trail, never a queue that stops until something else happens.
 */
export async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let interval = 60
  let failures = 0
  /** The wake the next round follows, from a webhook wake; absent means a round in its normal order. */
  let waking: WakeTrail | undefined
  /** Set by the Webhook plugin when it writes a wake hint, so the sleep ends early instead of at the interval. */
  let awakened = false
  const unsubscribe = onWake(ctx, () => { awakened = true })
  /** True when a rate-limited round already slept its woken interval, so the loop does not sleep again for it. */
  let rateHit = false
  /** One round on behalf of a wake: its families read first, and what their notification and repository reads found. */
  const round = async (wake: readonly WakeFamily[]): Promise<WakeFindings> => {
    const config = ctx.config<GithubConfig>(SOURCE)
    const findings: WakeFindings = {}
    try {
      // The steps run within this one tick up to their first read: the wake's progress does not wait on a later timer.
      if (config) interval = await pollRound(ctx, signal, undefined, wake, { found: (family, count) => {
        if (family === 'notifications') findings.notifications = count
        else findings.repository = (findings.repository ?? 0) + count
      } })
      else ctx.report('github', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      // A rate-limit response is loud on the first hit and backs off a full interval instead of retrying into the ceiling;
      // the failed round does not advance the notification cursor, so the mention is picked up after the bucket resets.
      if (rateLimited(error)) {
        ctx.report('github', health('error', 'rateLimit', { error: String(error) }))
        failures = 0
        rateHit = true
        await sleepUntilWake(ctx, Math.max(interval, config?.pollSeconds ?? 60) * 1000, signal, () => awakened, () => { awakened = false })
        return findings
      }
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('github', failed)
    }
    return findings
  }
  await ctx.ready
  reportIngress(ctx)
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('github', health('paused', 'setupPending')); return }
  /** Starts a round on this tick and answers it once it settles; the next round reads its result when it is there. */
  const start = (wake: readonly WakeFamily[]): Promise<WakeFindings> => {
    const pending: Promise<WakeFindings> = Promise.resolve().then(() => round(wake))
    return pending.catch(() => ({}))
  }
  /** False until the first round has begun, whose sleep is its interval alone: the loop's first round starts at once. */
  let settled = false
  while (!signal.aborted) {
    const followed = waking
    waking = undefined
    rateHit = false
    if (followed) await followWake(ctx, followed, wake => start(wake), signal)
    else await start([])
    if (signal.aborted) break
    // A hint written while the loop was not looking is still found by `takeWake`: the ring ends the sleep early, the
    // hint itself is the durable signal.
    const hint: WakeHint | undefined = takeWake(ctx)
    if (hint) {
      const at = Date.parse(hint.at)
      waking = { families: hint.families, at: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(), looks: [] }
    }
    // A wake waits a second so a burst of deliveries shares one round; a rate-limited round already waited, and the
    // loop's own first round, whose round started at once, waits its interval alone. A zero wait is no wait at all.
    const settle = waking && settled ? WAKE_SETTLE_MS : 0
    settled = true
    if (!rateHit) {
      const wait = waking ? settle : Math.max(interval, ctx.config<GithubConfig>(SOURCE)?.pollSeconds ?? 60) * 1000
      if (wait > 0) await sleepUntilWake(ctx, wait, signal, () => awakened, () => { awakened = false })
    }
  }
  unsubscribe?.()
}
/**
 * Sleeps for `ms` or until a webhook wake arrives, whichever is first. A hint written while this process was not looking
 * is still found by `takeWake` after a full interval, so the poll is a way to notice early, never the only way.
 */
async function sleepUntilWake(ctx: SourceContext, ms: number, signal: AbortSignal, awakened: () => boolean, clear: () => void): Promise<void> {
  const deadline = Date.now() + ms
  while (!signal.aborted && Date.now() < deadline) {
    // A ringing or a hint that committed before this iteration ends the sleep: the hint is read by the next round.
    if (awakened() || ctx.state.get(KV.webhook.wake) !== undefined) break
    await pause(Math.min(WAKE_POLL_MS, Math.max(1, deadline - Date.now())), signal)
  }
  clear()
}
/** The listeners the Webhook plugin's wake rings, by the Source context of the poller they wake. */
const wakeHooks = new WeakMap<SourceContext, Set<() => void>>()
/**
 * Rings the GitHub poller that shares `ctx`'s state, so a delivery starts the next round before the interval ends. The
 * hint itself stays the durable signal: a process that missed the ring still finds it, at the latest at the next interval.
 */
export function ringWake(ctx: SourceContext): void {
  for (const listener of wakeHooks.get(ctx) ?? []) listener()
}
/** The wake ring of a Source context is keyed by that context; a caller holding the same state rings through it. */
export const wakeRing = { ring: ringWake, on: onWake }
/** Registers a wake listener for a Source context, as the host's `onWake` does for the poller. */
export function onWake(ctx: SourceContext, listener: () => void): () => void {
  const found = wakeHooks.get(ctx) ?? new Set<() => void>()
  wakeHooks.set(ctx, found)
  found.add(listener)
  return () => { found.delete(listener) }
}
export interface Round {
  started: string; signal?: AbortSignal | undefined
  /** Pulls cached per qualified Issue/PR ref (`owner/name#n`); `read`, `dropped` and `abandoned` hold the same refs. */
  pulls: Map<string, Promise<Pull>>; read: Set<string>; failures: string[]; dropped: string[]; abandoned: string[]
  tally: Tally
  /** Latest GitHub `X-RateLimit-Remaining` observed during this round. */
  remaining?: number
}
export const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, pulls: new Map(), read: new Set(),
  failures: [], dropped: [], abandoned: [], tally: { skipped: 0 } })
/** The base clones a round reads Ticket branches from, by repository: `executor.baseClone` for its own, else the template. */
export function baseClonesOf(ctx: SourceContext): Map<string, string> | undefined {
  const { repository: watched } = ctx.deployment
  const tickets = ctx.tickets.open().flatMap(ticket => ticket.branch?.pr === undefined ? [ticket] : [])
  const repositories = [...new Set(tickets.flatMap(ticket => {
    const repository = repositoryOf(String(ticket.channels[0]?.address.repository ?? ''), watched)
    return repository ? [repository] : []
  }))]
  if (!repositories.length) return undefined
  // The branch's ref is read from the clone the Executor names for the repository, from the Executor's own settings.
  const clones = new Map<string, string>()
  for (const repository of repositories) {
    const clone = baseCloneOf(ctx, repository)
    if (clone) clones.set(repository, clone)
  }
  return clones
}
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
/** Throws once the round was stopped (signal aborted or Source switched off), so no cursor or side effect advances after it. */
function stillRunning(ctx: SourceContext, round: Round): void {
  if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
}
export interface Retry { since: string; pr: boolean; failedAt?: string; attempts?: number }
const RETRY_WINDOW_MS = 24 * 3600_000
/** True when GitHub returns HTTP 410 (Gone); HTTP 404 is retried because it can indicate revoked access to a private repository. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 410
/** Records a failed read on the Thread and in the round; deleted (410) or abandoned (24h+) threads do not fail the round. */
function failed(ctx: SourceContext, round: Round, ref: string, error: unknown, abandoned = false): void {
  if (deleted(error)) round.dropped.push(ref)
  else if (abandoned) round.abandoned.push(ref)
  else round.failures.push(`#${ref}: ${String(error)}`)
  ctx.threads.patch(`github:${ref}`, { pollError: String(error) })
}
/** Records the lowest response rate-limit headroom observed in the round for the budget guard. */
function observeRemaining(round: Round, headers: string): void {
  const remaining = remainingRateLimit(headers)
  if (remaining !== undefined) round.remaining = round.remaining === undefined ? remaining : Math.min(round.remaining, remaining)
}
/** Stores the head and per-page CI cache only when at least one page ETag can be sent on the next poll. */
function cacheFields(cache: CiCache): Partial<CiCache> {
  const hasEtag = (cache.checksPages ?? []).some(page => page.etag) || (cache.statusPages ?? []).some(page => page.etag)
  if (!cache.head || !hasEtag) return {}
  return { head: cache.head, ...cache.validatedAt !== undefined ? { validatedAt: cache.validatedAt } : {},
    ...cache.checksPages ? { checksPages: cache.checksPages } : {}, ...cache.statusPages ? { statusPages: cache.statusPages } : {} }
}
const ListedSchema = CommentSchema.extend({ issue_url: z.string().nullish(), pull_request_url: z.string().nullish(),
  labels: z.array(z.looseObject({ name: z.string() })).nullish() })
/** Repository-wide event streams; GitHub's `/issues` endpoint includes PRs, and `/issues/comments` covers issue and PR conversation comments (excluding inline review comments). */
const STREAMS = [
  { id: 'issues', observed: (config: GithubConfig) => config.observeIssues || config.observePulls, path: 'issues?state=all' },
  { id: 'comments', observed: (config: GithubConfig) => config.observeComments, path: 'issues/comments?' },
  { id: 'review-comments', observed: (config: GithubConfig) => config.observeComments, path: 'pulls/comments?' },
] as const
const SUPPRESSING_LABEL = 'needs-human'
const ORG_ISSUES_PAGE_SIZE = 100
/** Parses a stored instant, or undefined when the value is not a valid date: the cursor is written by the watcher and by
 * external helpers (a rewind takes operator input), so garbage must fall back to safe defaults instead of NaN. */
const parseInstant = (value: string | undefined): number | undefined => {
  if (!value) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}
/** Reads the ETag response header, if present. */
function etagOf(headers: string): string | undefined {
  const line = headers.split(/\r?\n/).find(item => /^etag:/i.test(item))
  const value = line?.slice(line.indexOf(':') + 1).trim()
  return value || undefined
}
/** Returns the path and query of the GitHub `Link` header's `rel="next"` page, if present. */
function nextPagePath(headers: string): string | undefined {
  const line = headers.split(/\r?\n/).find(item => /^link:/i.test(item))
  if (!line) return undefined
  for (const part of line.slice(line.indexOf(':') + 1).split(',')) {
    const trimmed = part.trim()
    if (!trimmed.startsWith('<')) continue
    const close = trimmed.indexOf('>')
    if (close < 0 || !/(?:^|;)\s*rel="?next"?/i.test(trimmed.slice(close + 1))) continue
    const url = trimmed.slice(1, close)
    return url.startsWith('https://api.github.com/') ? url.slice('https://api.github.com/'.length) : url
  }
  return undefined
}
/** Extracts the canonical `owner/name` from an organization issue list item. */
function issueRepository(issue: GithubIssue): string | undefined {
  if (issue.repository?.full_name) return issue.repository.full_name
  const api = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/(?:issues|pulls)\/\d+$/.exec(issue.url ?? '')
    ?? /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/?$/.exec(issue.repository_url ?? '')
  if (api?.[1]) return api[1]
  return /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/\d+(?:[#/?]|$)/.exec(issue.html_url)?.[1]
}
/** Polls observed streams: organization Issues by label in organization mode (docs/009 stage 2); otherwise the repository-wide streams and default-branch CI. */
async function pollRepository(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  if (ctx.deployment.organization) {
    if (stopped(ctx, round)) return
    try { await readOrgIssues(ctx, round, config) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`issues: ${String(error)}`) }
    return
  }
  for (const stream of STREAMS) {
    if (stopped(ctx, round)) return
    if (!stream.observed(config)) { ctx.state.set(KV.github.stream(stream.id), undefined); continue }
    try { await readStream(ctx, round, stream.id, stream.path, config) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${stream.id}: ${String(error)}`) }
  }
  // When CI observation is turned off, clear the failure baseline but preserve the revision counter so future triggers have unique IDs.
  if (!config.observeCi) {
    const seen = ctx.state.get(KV.github.branchCi)
    ctx.state.set(KV.github.branchCi, seen && { revision: seen.revision })
    return
  }
  try { await pollBranchCi(ctx, round) }
  catch (error) { if (!stopped(ctx, round)) round.failures.push(`default branch CI: ${String(error)}`) }
}
/**
 * Polls the organization issue stream (docs/009 stage 2): open Issues from admitted repositories of the organization
 * updated since the stored cursor are admitted when they carry an admission label or mention the agent, unless labelled
 * `needs-human`. Pull requests, closed Issues and other owners are skipped. Every page of the window is followed before
 * the cursor advances; the ETag is kept only when the complete window fits on a single partial page.
 */
async function readOrgIssues(ctx: SourceContext, round: Round, config: GithubConfig): Promise<void> {
  const organization = ctx.deployment.organization
  if (!organization) return
  const name = KV.github.stream('issues')
  const stored = ctx.state.get(name)
  const storedStarted = typeof stored?.started?.issues === 'string' ? stored.started.issues : undefined
  const startedAt = parseInstant(storedStarted) ?? Date.parse(round.started)
  const started = { issues: new Date(startedAt).toISOString() }
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const since = new Date(Math.max(parseInstant(stored?.since) ?? Date.parse(round.started), horizon)).toISOString()
  const conditional = stored?.etag && stored.since === since ? ['-H', `If-None-Match: ${stored.etag}`] : []
  const firstPath = `orgs/${encodeURIComponent(organization)}/issues?filter=all&state=all&sort=updated&direction=asc&per_page=${ORG_ISSUES_PAGE_SIZE}&since=${encodeURIComponent(since)}`
  const { login } = ctx.deployment.github
  const fresh = (at: string | null | undefined) => Date.parse(at ?? '') >= Math.max(startedAt, horizon)
  const wanted = config.labels.map(row => row.label)
  const seen = new Set<string>()
  let target = firstPath
  let page = 0
  let firstEtag: string | undefined
  let completeSinglePage = false
  let newest: number | undefined
  while (true) {
    if (seen.has(target)) throw new Error('GitHub returned a repeated pagination link for organization issues')
    seen.add(target)
    stillRunning(ctx, round)
    let raw: string
    try { raw = await ctx.commands.withSignal(round.signal).apiAccount(target, '--include', ...(page === 0 ? conditional : [])) }
    catch (error) {
      if (page === 0 && error instanceof CliError && error.code === 304) return
      throw error
    }
    // `gh api --include` prints HTTP headers before the JSON body; tolerate a body-only answer from a CLI wrapper.
    const split = raw.search(/\r?\n\r?\n/)
    const headers = split < 0 ? '' : raw.slice(0, split)
    const body = split < 0 ? raw : raw.slice(split).trim()
    if (headers) observeRemaining(round, headers)
    if (page === 0) firstEtag = etagOf(headers)
    const items = validItems(ListedSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
    const pageNewest = Math.max(...items.map(item => Date.parse(item.updated_at ?? item.created_at ?? '')).filter(Number.isFinite))
    if (Number.isFinite(pageNewest) && (newest === undefined || pageNewest > newest)) newest = pageNewest
    for (const item of items) {
      stillRunning(ctx, round)
      if (sameName(item.user.login, login)) continue
      const parsed = IssueSchema.safeParse(item)
      if (!parsed.success) continue
      const issue = parsed.data
      if (issue.pull_request || issue.state !== 'open') continue
      if (!fresh(issue.updated_at ?? issue.created_at)) continue
      const repository = issueRepository(issue)
      if (!repository) continue
      const owner = /^([^/]+)\/[^/]+$/.exec(repository)?.[1]
      if (!owner || owner.toLowerCase() !== organization.toLowerCase()) continue
      if (!repositoryAdmitted(repository, config)) continue
      const names = new Set((issue.labels ?? []).map(label => label.name))
      if (names.has(SUPPRESSING_LABEL)) continue
      if (wanted.length && !mentions(issue.body ?? '', login) && !wanted.some(label => names.has(label))) continue
      await ctx.receive(issueTrigger(issue, login, repository))
      nameThread(ctx, githubRefId(repository, issue.number), issue.title)
    }
    const next = nextPagePath(headers)
    if (!next) {
      // A full page without a next link can still be the first page of a later window, so its ETag does not cover the window.
      completeSinglePage = page === 0 && items.length < ORG_ISSUES_PAGE_SIZE
      break
    }
    stillRunning(ctx, round)
    target = next
    page += 1
  }
  stillRunning(ctx, round)
  const moved = newest !== undefined ? cursorAt(new Date(newest).toISOString()) : since
  const next = Date.parse(moved) > Date.parse(since) ? moved : since
  const etag = completeSinglePage ? firstEtag : undefined
  // The ETag belongs to this complete single-page request, which the next round repeats only while the cursor stays unchanged.
  ctx.state.set(name, { since: next, started, ...etag && next === since ? { etag } : {} })
}
/**
 * Polls one repository-wide event stream (oldest first) since its cursor and steps the cursor to five seconds before the
 * newest item (`cursorAt`), relying on Trigger ID deduplication so repeated messages are no-ops. While the cursor stays
 * unchanged (including when clamped to the hourly horizon), sending the last page's ETag makes an unchanged list return
 * HTTP 304 and cost no rate limit. Items from before their kind was switched on or beyond the horizon are ignored.
 */
async function readStream(ctx: SourceContext, round: Round, id: string, path: string, config: GithubConfig): Promise<void> {
  const repository = ctx.deployment.repository
  const name = KV.github.stream(id)
  const stored = ctx.state.get(name)
  const kinds = id === 'issues' ? [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []] : ['comments']
  const before = typeof stored?.started === 'object' ? stored.started : {}
  const started: Record<string, string> = Object.fromEntries(kinds.map(kind => [kind, before[kind] ?? round.started]))
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const since = new Date(Math.max(parseInstant(stored?.since) ?? Date.parse(round.started), horizon)).toISOString()
  const conditional = stored?.etag && stored.since === since ? ['-H', `If-None-Match: ${stored.etag}`] : []
  let raw: string
  const listed = `${path}&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since)}`
  try { raw = await ctx.commands.withSignal(round.signal).api(listed, '--include', ...conditional) }
  catch (error) {
    if (error instanceof CliError && error.code === 304) return
    throw error
  }
  const { headers, body } = includedResponse(raw)
  observeRemaining(round, headers)
  const items = validItems(ListedSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const { login } = ctx.deployment.github
  const fresh = (at: string | null | undefined, kind: string) =>
    kind in started && Date.parse(at ?? '') >= Math.max(Date.parse(started[kind]!), horizon)
  for (const item of items) {
    // Stopping mid-stream aborts before advancing the cursor so unread items are retried.
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (sameName(item.user.login, login)) continue
    if (id === 'issues') {
      const issue = IssueSchema.safeParse(item)
      const pr = issue.success && !!issue.data.pull_request
      if (!issue.success || !fresh(issue.data.created_at, pr ? 'pulls' : 'issues')) continue
      // With a label filter on, an Issue or PR that neither mentions the agent nor carries an admitting label is not ingested.
      const wanted = config.labels.map(row => row.label)
      if (wanted.length && !mentions(issue.data.body ?? '', login)) {
        const names = new Set((issue.data.labels ?? []).map(label => label.name))
        if (!wanted.some(label => names.has(label))) continue
      }
      await ctx.receive(pr ? pullTrigger(issue.data, login, repository) : issueTrigger(issue.data, login, repository))
      nameThread(ctx, githubRefId(repository, issue.data.number), issue.data.title)
      continue
    }
    const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec((id === 'comments' ? item.issue_url : item.pull_request_url) ?? '')?.[1])
    if (!number || !fresh(item.updated_at ?? item.created_at, 'comments')) continue
    const isPr = id === 'review-comments' || /\/pull\//.test(item.html_url ?? '')
    const ref = { repository, number, isPr, ...item.html_url ? { url: item.html_url } : {} }
    const trigger = commentTrigger(item, ref, id === 'comments' ? 'conversation' : 'inline', login)
    if (trigger.text) await ctx.receive(trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(item.updated_at ?? '')).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  const next = Date.parse(moved) > Date.parse(since) ? moved : since
  const etag = etagOf(headers)
  // The ETag belongs to this request, which the next round repeats only while the cursor stays unchanged.
  ctx.state.set(name, { since: next, started, ...etag && next === since ? { etag } : {} })
}
/** Polls default-branch CI checks, emitting a trigger only when the set of failing checks changes after the initial baseline. */
async function pollBranchCi(ctx: SourceContext, round: Round): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal)
  const { default_branch: branch } = await commands.api(z.looseObject({ default_branch: z.string() }), '')
  const head = await commands.api(z.looseObject({ sha: z.string() }), `commits/${encodeURIComponent(branch)}`)
  const previous = ctx.state.get(KV.github.branchCi)
  // The first observation after switching on, renaming the default branch, or changing the repository establishes the baseline.
  const current = previous?.branch === branch && previous.repository === ctx.deployment.repository ? previous : undefined
  const cache: CiCache | undefined = current?.head === head.sha
    ? { head: current.head, ...current.validatedAt !== undefined ? { validatedAt: current.validatedAt } : {},
      ...current.checksPages ? { checksPages: current.checksPages } : {}, ...current.statusPages ? { statusPages: current.statusPages } : {} }
    : undefined
  const read = await pullChecksConditional(commands, head.sha, cache, round.tally)
  if (read.remaining !== undefined) round.remaining = read.remaining
  // An unchanged snapshot (both endpoints 304) leaves the stored baseline and its ETags as they are.
  if (read.unchanged && current) return
  const snapshot = read.snapshot
  const known = current?.failures
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Retain previous failures while checks are still running so recovery is reported only once all checks pass.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const summary = ciSummary(snapshot, branch, `github/commits/${head.sha}/checks`)
    const url = `https://github.com/${ctx.deployment.repository}/commit/${head.sha}`
    await ctx.receive(branchCiTrigger(branch, head.sha, revision, summary, url))
    ctx.threads.describe(`github:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: ciFact(counts) } })
  }
  ctx.state.set(KV.github.branchCi, { repository: ctx.deployment.repository, branch, failures: now, revision, ...cacheFields(read.cache) })
}
/**
 * One polling round: notifications, then observed repository streams, then the PRs of open tickets with their CI, then
 * subscribed Threads. Each step and each Issue, PR, or Thread fails independently so all steps run before the round fails.
 * Other read failures (including 404) fail the round toward the error threshold, whereas deleted (410) or abandoned
 * (24h+) threads are recorded only on the thread and in health detail.
 * @returns the effective polling interval in seconds: GitHub's requested interval or `pollSeconds`, doubled while the budget guard is active.
 */
/** One step of a polling round; `family` names the wake family that can add work to it, so a wake may start it first. */
export interface RoundStep { family?: WakeFamily; run(ctx: SourceContext, round: Round, signal?: AbortSignal): Promise<unknown> }
/** The steps of a full round in their normal order: notifications, repository streams, ticket pull requests, reverts, threads. */
export const ROUND_STEPS: readonly RoundStep[] = [
  { family: 'notifications', run: (ctx, round) => pollNotifications(ctx, round) },
  { family: 'repository', run: (ctx, round) => pollRepository(ctx, round) },
  { family: 'repository', run: (ctx, round, signal) => pollTicketPulls(ctx, signal, round) },
  { family: 'repository', run: (ctx, round, signal) => pollTicketBranches(ctx, signal, round, { baseClones: baseClonesOf(ctx) }) },
  { family: 'repository', run: (ctx, round, signal) => pollReverts(ctx, signal, round) },
  { family: 'threads', run: (ctx, round, signal) => pollThreads(ctx, signal, round) },
]
/** What one round observed for the poller that follows a wake (#369). */
export interface RoundObserver {
  /**
   * Called once a step answered: the step's family (`undefined` for one a wake cannot name), and the count it found, a
   * Trigger count on a repository stream or a notification count. A read that threw calls it not at all, so a failure is
   * never mistaken for a wake that found nothing.
   */
  found?: (family: WakeFamily | undefined, count: number) => void
}
export async function pollRound(ctx: SourceContext, signal?: AbortSignal, steps?: readonly RoundStep[], wake: readonly WakeFamily[] = [],
  observer: RoundObserver = {}): Promise<number> {
  const round = newRound(signal)
  // The keeper: a record past its retention is dropped about once a minute and at startup, so storage stays bounded
  // after a restart, and the delivery family's own cap refuses rather than this sweep racing it.
  const started = Date.parse(round.started)
  const lastSweep = Date.parse(ctx.state.get(KV.webhook.tracked)?.lastSweep ?? '')
  if (!Number.isFinite(lastSweep) || started - lastSweep >= KEEPER_INTERVAL_MS) {
    try { keepDeliveries(ctx, started) } catch (error) { round.failures.push(`webhook retention: ${String(error)}`) }
  }
  let notified: { value: { count: number; interval: number } } | { error: unknown } = { value: { count: 0, interval: 60 } }
  // A webhook wake only brings the families its event can add work to forward; every other step still runs in this
  // round, so a wake never skips a read — it decides the order, never which Triggers exist.
  const ordered = (steps ?? ROUND_STEPS).filter(step => step.family && wake.includes(step.family)).concat((steps ?? ROUND_STEPS).filter(step => !step.family || !wake.includes(step.family)))
  try {
    for (const step of ordered) {
      if (stopped(ctx, round)) break
      if (step.family === 'notifications') {
        notified = await step.run(ctx, round).then(value => ({ value: value as { count: number; interval: number } }), (error: unknown) => ({ error }))
        if ('value' in notified) observer.found?.(step.family, notified.value.count)
      } else {
        const found = await step.run(ctx, round)
        if (observer.found) observer.found(step.family, Array.isArray(found) ? found.length : 0)
      }
    }
  } finally {
    // Both follow the round however it ends, a read that threw included: the budget it observed, and the Webhook entry,
    // which says the ingress is not loaded here or nothing while the ingress owns it.
    if (round.remaining !== undefined) ctx.state.set(KV.github.budget, round.remaining)
    reportIngress(ctx)
  }
  if ('error' in notified) throw notified.error
  const { count, interval } = notified.value
  if (signal?.aborted) return interval
  if (round.failures.length) throw new Error(`${round.failures.length} GitHub reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const named = (refs: string[]) => [...new Set(refs)].sort((a, b) => a.localeCompare(b)).join(', ')
  const dropped = (round.dropped.length ? `; deleted on GitHub: ${named(round.dropped)}` : '')
    + (round.abandoned.length ? `; dropped after their reads kept failing: ${named(round.abandoned)}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : '')
  const base = Math.max(interval, ctx.config<GithubConfig>(SOURCE)?.pollSeconds ?? 60)
  const remaining = round.remaining ?? ctx.state.get(KV.github.budget)
  // Below the guard threshold, double the interval to slow the account's burn until headroom returns.
  if (remaining !== undefined && remaining < BUDGET_GUARD_THRESHOLD) {
    const effective = base * BUDGET_GUARD_FACTOR
    ctx.report('github', { ...health('paused', 'budgetGuard', { remaining: String(remaining), interval: String(effective) }), at: round.started })
    return effective
  }
  // A round's outcome replaces the `starting` claim with a static entry that carries no code, like the guarded one above:
  // a code would read as a part that has not run yet, or as a pause, on a Source that is simply polling.
  // The wake trail follows the round in the same entry, so a wake that found nothing is a gap in a series rather than a
  // silence, and the next ordinary round shows it beside the reads it made (#369).
  const trail = emptyWakes(ctx)
  ctx.report('github', { state: 'ready', detail: `${count} notifications; next poll ≥ ${base}s${dropped}${trail.length ? `; ${wakeDetail(trail)}` : ''}`,
    at: round.started })
  return base
}
/** Reads notifications since the cursor and each Issue or PR they name, advancing the cursor atomically with the retry map for failed reads; deleted (410) Issues are dropped once their error is recorded. */
/** How far back a fresh notification cursor reaches: requests made shortly before the Source went live are still read,
 * so the onboarding smoke and restart gaps need no rewind (ownima-workspace#16). */
const BOOT_CATCH_UP_MS = 60 * 60_000
/** How far before a notification's `updated_at` its Issue or PR is read: GitHub can stamp a notification a few seconds
 * after the comment it announces, so a read window starting at the cursor can land in between and skip that comment. */
const NOTIFICATION_LAG_MS = 60_000
/** Longest distance a notification lookback can step an already-advanced read window back, so an old notification
 * cannot replay a Thread's history. */
const NOTIFICATION_LOOKBACK_MS = 60 * 60_000
/** Resolves the effective notification cursor: the stored one, clamped to the migration watermark (a rewind below the
 * upgrade cannot re-read references in their legacy identity), or a bounded catch-up seed on a fresh or invalid cursor.
 * The window is measured from the round's own start, so the catch-up stays deterministic within the round's timeline.
 * Every database at the current schema carries a valid watermark — a fresh one at creation, a migrated one at the
 * migration — so a missing or malformed watermark is corruption and fails the round loudly. */
function notificationSince(state: StoreLike, round: Round): { since: string; floor: number } {
  const floor = parseInstant(state.get(KV.migration.watermark))
  if (floor === undefined)
    throw new Error('The migration watermark is missing or unreadable; the notification cursor cannot be resolved safely')
  const stored = parseInstant(state.get(KV.github.since))
  const candidate = stored ?? Math.max(Date.parse(round.started) - BOOT_CATCH_UP_MS, floor)
  return { since: new Date(Math.max(candidate, floor)).toISOString(), floor }
}
/** Resolves the read window of one notified Issue or PR from its base cursor: steps back to at most
 * `NOTIFICATION_LAG_MS` before the notification's own `updated_at`, bounded by `NOTIFICATION_LOOKBACK_MS` and the
 * migration watermark. Without a readable `updated_at` the base cursor is kept. */
function notificationReadSince(base: string, updatedAt: string | null | undefined, floor: number): string {
  const notificationAt = parseInstant(updatedAt ?? undefined)
  const baseAt = Date.parse(base)
  if (notificationAt === undefined || !Number.isFinite(baseAt)) return base
  const lookback = Math.max(notificationAt - NOTIFICATION_LAG_MS, baseAt - NOTIFICATION_LOOKBACK_MS, floor)
  return new Date(Math.min(baseAt, lookback)).toISOString()
}
/** The store shape the cursor resolution reads; the SourceContext state and tests provide it. */
interface StoreLike {
  get<V>(name: Key<V>): V | undefined
  set<V>(name: Key<V>, value: V): void
}
async function pollNotifications(ctx: SourceContext, round: Round): Promise<{ count: number; interval: number }> {
  const { state } = ctx
  const commands = ctx.commands.withSignal(round.signal)
  const { since, floor } = notificationSince(state, round)
  const config = ctx.config<GithubConfig>(SOURCE) ?? GithubConfigSchema.parse({})
  const { repository, organization } = ctx.deployment
  // The repository filter only narrows notification admission in organization mode; followed threads stay watched
  // in assertWatched below (docs/009).
  const watched = (full: string): boolean => organization
    ? full.split('/')[0]!.toLowerCase() === organization.toLowerCase() && repositoryAdmitted(full, config)
    : sameName(full, repository)
  // Repository mode reads the repository's notifications; organization mode reads the account-wide stream, which mentions
  // in every watched repository reach (docs/009), and matches the owner segment plus the optional repository filter.
  const path = `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`
  const raw = await (organization ? commands.apiAccount(path, '--include') : commands.api(path, '--include'))
  const { headers, body } = includedResponse(raw)
  observeRemaining(round, headers)
  const asked = Number(/x-poll-interval:\s*(\d+)/i.exec(headers)?.[1] ?? 60)
  const interval = Math.max(60, Number.isFinite(asked) ? asked : 60)
  const notifications = /rel="next"/.test(headers)
    ? await notificationsPages(commands, organization, path, round.tally)
    : validItems(NotificationSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const retries = { ...state.get(KV.github.retries) }
  // Failed items from the previous round run first, followed by newly notified items in chronological order; each is read once.
  // Retry-map keys and cursors are repository-qualified refs (`owner/name#n`), so each read names its repository.
  // A read window follows the notification's own `updated_at` (bounded lookback) rather than only the global cursor, so a
  // notification stamped after the comment it announces still reaches that comment.
  const items = new Map(Object.entries(retries))
  // Drop retries whose repository the filter no longer admits, so changing the filter takes effect without a restart.
  for (const ref of items.keys()) {
    const parsed = parseGithubThread(ref)
    if (parsed && !watched(parsed.repository)) { items.delete(ref); delete retries[ref] }
  }
  for (const notification of notifications.reverse()) {
    if (!watched(notification.repository.full_name)) continue
    const repo = notification.repository.full_name
    const address = githubAddress(notification.subject.url ?? '', repo)
    if (!address || address.discussion) continue
    const ref = githubRefId(repo, address.number)
    if (items.has(ref)) continue
    const base = [state.get(KV.github.cursor(ref)) ?? since, since].sort((a, b) => a.localeCompare(b)).at(-1)!
    items.set(ref, { since: notificationReadSince(base, notification.updated_at, floor), pr: address.pr })
  }
  await bounded([...items], POLL_CONCURRENCY, () => stopped(ctx, round), async ([ref, item]) => {
    round.read.add(ref)
    try {
      await readNotified(ctx, round, ref, item)
      delete retries[ref]
    } catch (error) {
      if (stopped(ctx, round)) return
      const retry = { ...item, failedAt: item.failedAt ?? round.started, attempts: (item.attempts ?? 0) + 1 }
      // Abandon notification retries after 24 hours of failures so a permanently unreadable thread does not hold source health in error; its cursor stays so a later notification or thread poll still reads what was missed.
      const abandoned = Date.parse(round.started) - Date.parse(retry.failedAt) >= RETRY_WINDOW_MS
      failed(ctx, round, ref, error, abandoned)
      if (!deleted(error) && !abandoned) { retries[ref] = retry; return }
      delete retries[ref]
    }
  })
  if (stopped(ctx, round)) return { count: notifications.length, interval }
  ctx.atomic(() => { state.set(KV.github.since, cursorAt(round.started)); state.set(KV.github.retries, retries) })
  return { count: notifications.length, interval }
}
/** Pages the notifications list: account-wide in organization mode, repository-scoped otherwise. */
function notificationsPages(commands: Commands, organization: string | undefined, path: string, tally?: Tally): Promise<(z.infer<typeof NotificationSchema>)[]> {
  return organization ? commands.pagesAccount(NotificationSchema, path, tally) : commands.pages(NotificationSchema, path, tally)
}
/** Reads one notified Issue or PR; `ref` is the repository-qualified identity the notification named. */
async function readNotified(ctx: SourceContext, round: Round, ref: string, item: Retry): Promise<void> {
  const { repository, number } = assertWatched(ctx, ref)
  const commands = ctx.commands.at(repository).withSignal(round.signal)
  const { since } = item
  let isPr = item.pr
  if (!isPr) {
    const issue = await commands.api(IssueSchema, `issues/${number}`)
    stillRunning(ctx, round)
    // `issues/<n>` also returns PRs with `pull_request` set; handle them in the PR branch below.
    isPr = !!issue.pull_request
    if (!isPr) {
      // An Issue opened by someone other than the agent since the cursor brings its body so a mention in it reaches the gate.
      // A mention added by a later edit to the body is not read: only the author can be the actor of the body.
      const { login } = ctx.deployment.github
      const opened = Date.parse(issue.created_at) >= Date.parse(since) && !sameName(issue.user.login, login)
      if (opened) await ctx.receive(issueTrigger(issue, login, repository))
      await intakeComments(ctx, { repository, number, isPr: false, url: issue.html_url }, since, round)
      nameThread(ctx, ref, issue.title)
    }
  }
  if (isPr) {
    const pr = await pull(ctx, round, ref)
    stillRunning(ctx, round)
    // Emit a PR description trigger for PRs opened since the cursor; its ID is the same as the one produced by the repository PR stream.
    const { login } = ctx.deployment.github
    if (pr.created_at && Date.parse(pr.created_at) >= Date.parse(since) && !sameName(pr.user.login, login)) {
      const opened = { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at, html_url: pr.html_url }
      await ctx.receive(pullTrigger(opened, login, repository))
    }
    await intakeComments(ctx, { repository, number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
    if (pr.title) nameThread(ctx, ref, pr.title)
  }
  stillRunning(ctx, round)
  ctx.state.set(KV.github.cursor(ref), cursorAt(round.started))
  ctx.threads.patch(`github:${ref}`, { pollError: undefined })
}
/** Throws when a qualified reference names a repository this deployment does not watch: reading it here would silently
 * address a same-numbered Issue or PR of the configured repository instead (docs/009 F1). */
function assertWatched(ctx: SourceContext, ref: string): { repository: string; number: number } {
  const parsed = parseGithubThread(ref)
  if (!parsed) throw new Error(`GitHub thread ${ref} has no repository-qualified reference`)
  const { repository, organization } = ctx.deployment
  // The repository filter does not hide threads the agent already takes part in: subscribed threads and open-ticket
  // PRs stay watched even if their repository is excluded from notification admission (docs/009).
  const watched = organization && !repository
    ? parsed.repository.split('/')[0]!.toLowerCase() === organization.toLowerCase()
    : sameName(parsed.repository, repository)
  if (!watched) throw new Error(`GitHub ${ref} belongs to ${parsed.repository}, which this deployment does not watch`)
  return parsed
}
/** Reads and observes a PR at most once per polling round, cached by its qualified ref. */
function pull(ctx: SourceContext, round: Round, ref: string): Promise<Pull> {
  const parsed = assertWatched(ctx, ref)
  let read = round.pulls.get(ref)
  if (!read) {
    read = readPull(ctx, parsed, round.signal).then(async pr => {
      stillRunning(ctx, round)
      await observePull(ctx, pr)
      return pr
    })
    round.pulls.set(ref, read)
  }
  return read
}
async function intakeComments(ctx: SourceContext, ref: PullRef, since: string, round: Round): Promise<void> {
  assertWatched(ctx, githubRefId(ref.repository, ref.number))
  const commands = ctx.commands.at(ref.repository).withSignal(round.signal)
  const { login } = ctx.deployment.github
  const kinds = ref.isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const
  for (const kind of kinds) {
    stillRunning(ctx, round)
    const suffix = `&since=${encodeURIComponent(since)}`
    const path = kind === 'conversation' ? `issues/${ref.number}/comments?per_page=100${suffix}` : kind === 'inline' ? `pulls/${ref.number}/comments?per_page=100${suffix}` : `pulls/${ref.number}/reviews?per_page=100`
    const comments = await commands.pages(CommentSchema, path, round.tally)
    for (const comment of comments) {
      // Stopping mid-read throws so the thread's cursor stays where it was.
      stillRunning(ctx, round)
      const timestamp = Date.parse(comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
      if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) continue
      if (sameName(comment.user.login, login)) continue
      // A review decision without a body still reaches the ticket: a worker may be waiting for that approval.
      const trigger = commentTrigger(comment, ref, kind, login)
      if (trigger.text) await ctx.receive(trigger)
    }
  }
}
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const refs = [...new Map(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true)).map(ref => [githubRefId(ref.repository, ref.number), ref])).values()]
  await bounded(refs, POLL_CONCURRENCY, () => stopped(ctx, round), async ref => {
    const id = githubRefId(ref.repository, ref.number)
    try {
      const pr = await pull(ctx, round, id)
      stillRunning(ctx, round)
      if (pr.state !== 'closed' && !pr.merged) await pollChecks(ctx, round, id, pr)
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, id, error) }
  })
}
/**
 * Polls each open Ticket's own branch for the pull request it opened (#362): a pull request created after a Ticket's branch was
 * recorded moves nothing the notification stream and the PR streams are ordered by, so this is the read that finds it. A branch
 * whose pull request is known, or that was looked for in the last `BRANCH_LISTING_MS`, is left to `pollTicketPulls`, which
 * follows what it found; the listings themselves are kept on the Source's state, from one round to the next.
 */
export async function pollTicketBranches(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal),
  /** The base clone a branch is read from, by repository: the one the deployment prepares its workspaces from. */
  options: { baseClones?: Map<string, string> | undefined } = {}): Promise<void> {
  const branches = ctx.tickets.branches()
  if (!branches.length) return
  const listings = BranchListings.parse(ctx.state.get(KV.github.branches) ?? {})
  const before = JSON.stringify(listings)
  const olderThan = new Date(Date.now() - BRANCH_LISTING_MS).toISOString()
  // Keyed by repository and branch: two Tickets' branches of the same name in different repositories are different branches.
  const pending = new Map<string, { repository: string; branch: string; ticket: Ticket }>()
  const { repository: watched } = ctx.deployment
  for (const ticket of ctx.tickets.open()) {
    const branch = ticket.branch
    // A branch whose pull request is known is no more looked for: `pollTicketPulls` follows what was found.
    if (branch?.pr !== undefined) continue
    // The repository the Ticket was dispatched in is the one its origin names; a Ticket from a chat is in the one watched.
    const repository = repositoryOf(String(ticket.channels[0]?.address.repository ?? ''), watched)
    if (branch && repository) pending.set(`${repository}#${branch.name}`, { repository, branch: branch.name, ticket })
  }
  await bounded([...pending.values()], POLL_CONCURRENCY, () => stopped(ctx, round), async ({ repository, branch }) => {
    try {
      const listed = await openPullsOn(ctx, repository, branch, round.signal, listings, olderThan)
      stillRunning(ctx, round)
      if (listed === undefined) return
      // A list that names none is what a query sorted by creation says when it stopped early: the clone the deployment prepares
      // workspaces from is asked whether the branch was pushed, and what it answers is what is left for now.
      const pushed = listed.length > 0 || await branchVisible(ctx, repository, branch, { clone: options.baseClones?.get(repository), signal: round.signal })
      if (!pushed) return
      ctx.tickets.claim(threadKey({ source: SOURCE, id: githubRefId(repository, listed[0]!) }), branch)
      // The pull request is followed now: what it holds is read as any followed one is.
      for (const number of listed) await pull(ctx, round, githubRefId(repository, number))
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, repository, error) }
  })
  if (stopped(ctx, round)) return
  if (JSON.stringify(listings) !== before) ctx.state.set(KV.github.branches, listings)
}
/**
 * Polls the default-branch commits of repositories with followed pull requests for revert commits that name one of them.
 * A matching revert records a regret fact on that Ticket's disposition without creating a Trigger, Ticket or message.
 */
export async function pollReverts(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const repositories = new Set<string>()
  const followed = new Map<string, { ticket: Ticket; repository: string; number: number }[]>()
  for (const ticket of ctx.tickets.list()) for (const follow of ticket.follows ?? []) {
    const ref = pullRef(follow.thread)
    if (!ref) continue
    repositories.add(ref.repository)
    const id = `${ref.repository.toLowerCase()}#${ref.number}`
    followed.set(id, [...followed.get(id) ?? [], { ticket, repository: ref.repository, number: ref.number }])
  }
  await bounded([...repositories], POLL_CONCURRENCY, () => stopped(ctx, round), async repository => {
    try {
      const cursor = ctx.state.get(KV.github.commits(repository))
      const started = Date.parse(round.started)
      const bootstrap = new Date((Number.isFinite(started) ? started : Date.now()) - REVERT_BOOTSTRAP_LOOKBACK_MS).toISOString()
      const since = cursor?.since ?? bootstrap
      const query = `commits?per_page=100&since=${encodeURIComponent(since)}`
      const raw = await ctx.commands.at(repository).withSignal(round.signal).api(z.unknown(), query, '--paginate', '--slurp')
      if (stopped(ctx, round)) return
      const pages = Array.isArray(raw) ? raw : []
      const items = pages.every(Array.isArray) ? pages.flat() : pages
      const commits = validItems(CommitSchema, items, round.tally)
      const ordered = [...commits].sort((a, b) => (commitTime(a) ?? '').localeCompare(commitTime(b) ?? ''))
      let newest = cursor?.since
      for (const commit of ordered) {
        const at = commitTime(commit)
        if (at && (!newest || at > newest)) newest = at
        for (const pull of revertReferences(commit.commit.message, repository)) {
          for (const item of followed.get(`${pull.repository.toLowerCase()}#${pull.number}`) ?? []) {
            if (stopped(ctx, round)) return
            const regret = regretFact(commit, item, item.ticket.id)
            if (regret) ctx.tickets.recordRegret(item.ticket.id, regret)
          }
        }
      }
      if (newest && newest !== cursor?.since) ctx.state.set(KV.github.commits(repository), { since: newest })
      else if (!cursor) ctx.state.set(KV.github.commits(repository), { since: round.started })
    } catch (error) {
      if (!stopped(ctx, round)) round.failures.push(`${repository} commits: ${String(error)}`)
    }
  })
}
/** Polls a PR's CI checks conditionally; only changes after the first baseline observation become Triggers. */
async function pollChecks(ctx: SourceContext, round: Round, ref: string, pr: Pull): Promise<void> {
  const previous = ctx.state.get(KV.github.ci(ref))
  const cache: CiCache | undefined = previous?.head === pr.head.sha
    ? { head: previous.head, ...previous.validatedAt !== undefined ? { validatedAt: previous.validatedAt } : {},
      ...previous.checksPages ? { checksPages: previous.checksPages } : {}, ...previous.statusPages ? { statusPages: previous.statusPages } : {} }
    : undefined
  const read = await pullChecksConditional(ctx.commands.at(pr.repository).withSignal(round.signal), pr.head.sha, cache, round.tally)
  stillRunning(ctx, round)
  if (read.remaining !== undefined) round.remaining = read.remaining
  if (read.unchanged) return
  const snapshot = read.snapshot
  const fingerprint = key(JSON.stringify(snapshot))
  const cached = cacheFields(read.cache)
  if (previous?.fingerprint === fingerprint) {
    ctx.state.set(KV.github.ci(ref), { fingerprint, revision: previous.revision, ...cached })
    return
  }
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, `PR #${pr.number}`, `github/pulls/${pr.number}/checks`)))
  ctx.state.set(KV.github.ci(ref), { fingerprint, revision, ...cached })
  ctx.threads.describe(`github:${ref}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
function nameThread(ctx: SourceContext, ref: string, title: string): void {
  ctx.threads.patch(`github:${ref}`, { title })
  ctx.threads.describe(`github:${ref}`, { label: `${ref} ${title}`, facts: { number: { value: ref } } })
}
/** Polls subscribed Issue and PR Threads not already read in this round; a deleted (410) Issue is still polled within the horizon (costing one read) and does not fail the round. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      if (deleted(error)) round.dropped.push(thread.ref.id); else round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => round.read.has(thread.ref.id), Date.now, POLL_CONCURRENCY)
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  // The default branch's CI Thread has no Issue or PR to read; its CI arrives as Triggers.
  if (thread.ref.id.startsWith('ci:')) return
  const ref = assertWatched(ctx, thread.ref.id)
  const number = ref.number
  // An ended PR is not polled: a later human comment arrives through the notification stream (which reads the PR's
  // comments once per notification, not per round), so re-reading a dormant PR every round — four unconditional requests
  // (`pulls/N`, `issues/N/comments`, `pulls/N/comments`, `pulls/N/reviews`) — burns the account's rate limit for nothing.
  // A subscription whose ticket record is missing is not proof of an end: only every resolved ticket being ended skips it.
  const tickets = thread.subscriptions.map(id => ctx.tickets.get(id))
  if (thread.meta.isPr === true && tickets.length && tickets.every(ticket => ticket !== undefined && !liveTicket(ticket))) return
  round.read.add(thread.ref.id)
  if (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
    const issue = await ctx.commands.at(ref.repository).withSignal(round.signal).api(IssueSchema, `issues/${number}`)
    stillRunning(ctx, round)
    ctx.threads.patch(thread.key, { number, isPr: !!issue.pull_request, url: issue.html_url })
    if (issue.title) nameThread(ctx, thread.ref.id, issue.title)
    thread = ctx.threads.get(thread.key) ?? thread
  }
  const checkpoint = KV.github.cursor(thread.ref.id)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  if (thread.meta.isPr === true) {
    const pr = await pull(ctx, round, thread.ref.id)
    stillRunning(ctx, round)
    await intakeComments(ctx, { repository: ref.repository, number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
  } else await intakeComments(ctx, { repository: ref.repository, number, isPr: false }, since, round)
  stillRunning(ctx, round)
  ctx.state.set(checkpoint, cursorAt(round.started))
}
