/**
 * The management API the panel reads, answered in the page by deterministic fixtures instead of a DSH host: the capability
 * bootstrap, then the reads the Source settings page makes. The panel keeps its real request path (the capability token and
 * the read-only service credential it presents) while nothing is taken from a host, a clock or a random source. A request to
 * any other origin is refused, so a capture cannot reach the network.
 */
import { TICKETS, THREADS, TRIGGERS, threadPage, ticketPage } from './records.ts'

/** The capability secret the fixture's bootstrap hands the panel; the panel sends it back as its service credential. */
export const CAPABILITY = 'visual-capture-service-credential'
/** What a read the fixture does not model answers: an empty page, so an unrelated view renders empty rather than broken. */
const empty = { items: [], total: 0, next_offset: null }

const MACHINE = { stateDir: '/srv/dsh-superagent', promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 }
const STATE = {
  setup: { machine: MACHINE, problem: null, feishuProblem: null,
    accounts: { repository: 'acme/widgets', organization: undefined, agent: 'agent-bot',
      feishu: { appId: 'cli_bot', brand: 'feishu', botId: 'ou_bot', name: 'Widgets Bot' } } },
  load: { running: 0, queued: 0, maxWorkers: 2 }, masterId: 'master', paused: false,
  versions: { dsh: '0.3.0-rc.4', commit: 'visual', schema: 13, node: '24.22.3' },
  principal: { kind: 'service', scopes: ['inspection:read', 'diagnostics:read'] },
}

const SOURCE_ROW = (id: string, title: { zh: string; en: string }) => ({ id, title, installed: true, enabled: true, state: 'ready',
  health: [{ name: id, state: 'ready', detail: '' }], stats: { received: 12, filtered: 2, lastAt: '2026-01-01T00:00:00Z' }, filtered: [], dropped: [] })
const SOURCES = [SOURCE_ROW('feishu', { zh: '飞书', en: 'Feishu' }), SOURCE_ROW('github', { zh: 'GitHub', en: 'GitHub' })]

/** The GitHub Source kind's card, with the field list and labels `src/sources/github.ts` registers. */
const GITHUB = { id: 'github', kind: 'github', title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '监听一个仓库或组织，把提及、评论、拉取请求和默认分支的 CI 变成触发。',
    en: 'Polls a repository or organization for mentions, comments, pull requests and default-branch CI.' },
  installed: true, restarts: ['repository', 'organization'],
  value: { enabled: true, config: { repository: 'acme/widgets', organization: '', cli: 'gh-agent', pollSeconds: 60, failuresBeforeError: 3,
    observeIssues: true, observePulls: true, observeComments: false, observeCi: false, labels: [{ label: 'ready-for-agent' }],
    repositories: [], excludedRepositories: [] } },
  revision: 3, facts: { cli: { zh: '当前账号 @agent-bot', en: 'Current account @agent-bot' } }, labels: {},
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', label: { zh: '监听的仓库', en: 'Repository' },
      hint: { zh: '写作 owner/name。与组织互斥；仓库模式接收这个仓库的通知和讨论；保存时检查智能体账号能否推送到它，然后重启 dsh-superagent。',
        en: 'Written owner/name. Mutually exclusive with Organization; repository mode receives this repository\'s notifications and discussion; saving checks that the agent account can push to it, then restarts dsh-superagent.' } },
    { key: 'organization', type: 'text', pattern: '[A-Za-z0-9_.-]+', label: { zh: '监听的组织', en: 'Organization' },
      hint: { zh: '写作 owner。组织模式接收这个组织任何仓库里发给智能体的通知，以及带准入标签的 Issue，并跟随它参与的讨论；保存时检查智能体账号能读到组织，然后重启 dsh-superagent。',
        en: 'Written owner. Organization mode receives the agent\'s notifications in every repository of this owner and Issues carrying an admission label, and follows the discussions it takes part in.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitHub CLI', en: 'Agent GitHub CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。',
        en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' },
      hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' },
      hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。',
        en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。',
        en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。',
        en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。',
        en: 'Failures of the default branch\'s CI, and its recovery, are received.' } },
    { key: 'labels', type: 'rows', label: { zh: '接收这些标签的 Issue/PR', en: 'Accept Issues/PRs with these labels' },
      hint: { zh: '从“接收仓库里的新 Issue/PR”流和组织 Issue 流里，只接收带有其中任一标签、且没有 @ 智能体的 Issue/PR。',
        en: 'Only receive unaddressed Issues/PRs carrying one of these labels.' },
      columns: [{ key: 'label', type: 'text', label: { zh: '标签', en: 'Label' }, pattern: '[A-Za-z0-9_.-]+' }] },
    { key: 'repositories', type: 'rows', label: { zh: '只接收这些仓库', en: 'Only receive these repositories' },
      hint: { zh: '组织模式下只接收名单里仓库的通知和 Issue；留空表示整个组织。', en: 'In organization mode, only receive notifications and Issues from repositories on this list.' },
      columns: [{ key: 'repository', type: 'text', label: { zh: '仓库', en: 'Repository' }, pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+' }] },
    { key: 'excludedRepositories', type: 'rows', label: { zh: '不接收这些仓库', en: 'Exclude these repositories' },
      hint: { zh: '组织模式下不接收名单里仓库的通知和 Issue，优先于上面的名单。', en: 'In organization mode, do not receive notifications or Issues from repositories on this list.' },
      columns: [{ key: 'repository', type: 'text', label: { zh: '仓库', en: 'Repository' }, pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+' }] },
  ],
  policy: { fields: [], explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account.' } } }

/** The Executor block as the settings schema holds it: `executor` and `pause` come from one block, so an empty one renders nothing. */
const EXECUTOR = { model: null, routing: { enabled: false, tasks: { coding: null, research: null, review: null, other: null } },
  maxWorkers: 2, directory: '', prepare: '', baseClone: '', baseCloneTemplate: '', baseCloneRoots: [], baseBranch: 'main',
  blockedCommands: [] }
const SETTINGS = {
  sources: [GITHUB],
  // The execution root the deployment names, and the variables a prepare command reads.
  environment: { root: '/srv/dsh-superagent/work', variables: [
    { owner: 'executor', enabled: true, variables: [{ key: 'DSH_SUPERAGENT_DIR', description: { zh: '工单的执行目录', en: 'The ticket directory' } }] },
    { owner: 'github', enabled: true, variables: [{ key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '仓库', en: 'Repository' } }] }] },
  blocks: { policy: { value: { paused: false }, revision: 1 }, eval: { value: {}, revision: 0 }, executor: { value: EXECUTOR, revision: 0 } },
}
const PROMPTS = { masterId: 'master', sections: [], skillName: 'dsh-superagent', builtin: ['feishu', 'github'], skillPrefix: 'skill',
  revision: 0, current: { revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: { sections: {}, skills: [] } },
  defaults: { sections: {}, skills: [] }, parts: [], defaultChanged: [], revisions: [{ revision: 0, previousRevision: null, savedAt: '',
    source: 'defaults', changed: [] }], sessions: [], notificationPending: false, next_offset: null }
const HISTORY = { current: 3, policyVersion: '0000000000000000', items: [] }
const OVERVIEW = { tickets: { open: 0, person: 0, ended: 0 }, threads: 0, triggers: { today: 0, filtered: 0 }, health: [] }

const ROUTES: Record<string, unknown> = {
  'GET state': STATE, 'GET overview': OVERVIEW, 'GET sources': SOURCES, 'GET settings': SETTINGS, 'GET history': HISTORY,
  'GET prompts': PROMPTS, 'GET tickets': TICKETS, 'GET threads': THREADS, 'GET triggers': TRIGGERS,
  'GET search': { items: [], threads: [] }, 'GET person': [], 'GET credentials': [], 'GET audit': { items: [], total: 0, next_offset: null },
  // The model catalog a settings form reads for its fields: a settings page of any group renders its fields only once it has one.
  'GET models': { default: { provider: 'deepseek', model: 'deepseek-chat' }, groups: [], failures: [] },
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

/** What the page asked and how often it fetched the capability secret. */
export interface Probe { requests: string[]; capability: number }
export const probe = (): Probe => ({ requests: [], capability: 0 })

/** Bind the fixture to the page's `fetch`; the refused foreign origin makes an accidental network call visible. */
export function install(server: Probe): void {
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw, location.origin)
    if (url.origin !== location.origin) return json({ error: 'The visual-capture fixture answers no external request' }, 400)
    if (url.pathname === '/orchestrator/capability') { server.capability++; return json({ token: CAPABILITY }) }
    const path = url.pathname.replace('/orchestrator/api/', '')
    const method = init?.method ?? 'GET'
    server.requests.push(`${method} ${path}${url.search}`)
    const authorization = new Headers(init?.headers).get('authorization')
    if (authorization !== `Bearer management-token-${CAPABILITY}`) return json({ error: 'Unauthorized' }, 401)
    if (method !== 'GET') return json({ error: 'Operator credential required', code: 'operatorRequired' }, 403)
    const ticket = /^tickets\/([^/]+)$/.exec(path)?.[1]
    if (ticket) return json(ticketPage(decodeURIComponent(ticket)))
    const thread = /^thread\/(.+)$/.exec(path)?.[1]
    if (thread) return json(threadPage(decodeURIComponent(thread)))
    const route = `${method} ${path}`
    return route in ROUTES ? json(ROUTES[route]) : json(empty)
  }
}
