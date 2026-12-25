# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for a GitHub repository or a whole organization, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub and, optionally, Feishu; the bundle also includes a text-only Telegram Source (Slice 1), disabled by default. When someone allowed asks for work, it opens a Ticket, works in its own agent Session and directory, and answers in the original conversation, for example with a pull request. It can review the agent's own pull requests from a Session independent of the author Worker, and it exports attributable decision records. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## In 30 seconds

| | |
|---|---|
| **What** | A DeepSeek Harness bundle that turns GitHub, Feishu or Telegram activity into authorized Tickets and worker runs for one repository or a GitHub organization. |
| **Why** | An agent that can act for a whole team can waste a whole team's attention. It acts only when asked or when the team's Policy allows it, and speaks only when someone must act or can use the result. |
| **Try it** | Ask your coding agent to read [SETUP.md](SETUP.md) and set it up with you. Setup asks one short question at a time and shows the full plan before changing anything. |
| **Read next** | [docs/README.md](docs/README.md) chooses a path by intent: understand, run, operate, extend, or read the design records. |
| **Federation** | It is the federation's operations agent, but not a federation protocol participant yet: see [docs/012](docs/012-federation-boundary.md) and the [federation map](https://github.com/agent-federation/.github/blob/main/docs/federation/README.md). |

## What it does today

This table is the current capability overview. `Implemented` means the behavior exists in host code and has tests here; it does **not** mean a deployment has a verified OS, credential, federation or audit boundary. `Partially implemented` names the boundary that is still missing. `Planned` means there is no implementation. Each row links a capability page with the configuration path, the limits and the evidence; [docs/012](docs/012-federation-boundary.md) is an audit baseline pinned to `c321145`, not a live status page.

| Capability | Status | What it does | Read |
|---|---|---|---|
| GitHub Source (repository mode) | Implemented | Polls `gh api` for mentions, comments, pull requests and default-branch CI in one repository; replies in the thread. | [Sources](docs/features/sources.md#github) |
| GitHub webhook ingress | Partially implemented | An optional, disabled-by-default wake-only ingress verifies GitHub App deliveries and starts the next poll round early; Slice 1 has no public endpoint or App installation. | [Sources](docs/features/sources.md#github) |
| Organization scope | Implemented | Watches an organization: account-wide notifications plus the organization issue stream, with label admission; pull requests stay notification-only. | [Organization scope](docs/features/organization-scope.md) |
| Feishu Source | Implemented (optional) | Reads mentions in configured chats and replies in the same topic. | [Sources](docs/features/sources.md#feishu) |
| Telegram Source | Partially implemented | Text-only Slice 1, disabled by default; the runtime credential gate is unverified. | [Sources](docs/features/sources.md#telegram) |
| Policy and admission | Implemented | A deterministic gate and an assessment decide who may ask for work; accept modes are `off`, `observe` and `auto`; the Policy version is recorded on every Mandate. | [Policy and admission](docs/features/policy.md) |
| Policy compiler | Implemented | A deterministic compiler turns one Markdown policy document into a reviewable JSON proposal for the rules, with every clause mapped and a diff; it applies nothing. | [Policy and admission: policy compiler](docs/features/policy.md#policy-compiler) |
| Execution | Implemented | Each Ticket gets one persistent worker Session and directory, with background jobs, worker slots, retries and a structured end report. | [Execution](docs/features/execution.md) |
| Worker sandbox | Partially implemented | An optional U16-C rootless-container path with a broker and a guarded filesystem; without it, Workers share the operator's OS user. | [Execution: worker sandbox](docs/features/execution.md#worker-sandbox) |
| Reviewer workflow | Implemented (advisory) | Reviews the agent's own pull request from a Session independent of the author Worker; the head is pinned, a re-review reports only the delta, and the result never approves or merges. | [Reviewer workflow](docs/features/review.md) |
| Panel | Implemented | The web panel answers what needs a person, what is running, and what happened. | [Panel](docs/features/panel.md) |
| Management API | Implemented | Loopback API with service and operator principals, per-route scopes, an operator credential lifecycle, a mutation guard and an attributable audit record. | [Management API](docs/features/management-api.md) |
| Decision export | Implemented | A JSON Lines decision and disposition export plus a per-rule aggregate; it is not a tamper-evident evidence store. | [Decision export](docs/features/decision-export.md) |
| PAP decision-window receipt | Implemented | One decision window packed as a PAP v0.1 package with a stable canonical digest and verified offline by the pinned external `pap` verifier, with a per-check receipt; a PASS is never a trust or authorization verdict. CLI and receipt only, no UI. | [PAP decision-window receipt](docs/features/decision-export.md#pap-decision-window-receipt) |
| Diagnostics | Implemented (S1, opt-in) | A closed read-only query surface for maintenance, with fixed budgets, privacy rules and a cutover procedure. | [Diagnostics](docs/features/diagnostics.md) |
| Prompt packs | Implemented | Validates a role prompt pack read-only: the role allow-list, RFC 8785 content and config digests, the baseline, and a proof that `runtime/admission` reaches only the orchestrator prompt. Nothing is installed. | [Prompt packs](docs/features/prompt-packs.md) |
| Federation participant | Planned | No UIA identity, Gateway delegation evaluation, PAP verification or registry client is wired in. | [Federation participant](docs/features/federation.md) |

### How it fits the federation

dsh-superagent is the federation's operations agent: it takes shaped issues, dispatches worker runs, and requests independent reviews of pull requests. It does not hold merge authority: the host has no merge-specific decision logic, and any auto-merge is prompt-level Delivery guidance, performed through an external GitHub account and constrained by branch protection. Autonomous merges are outside the approved operating scope recorded in [docs/012](docs/012-federation-boundary.md). It is not a federation protocol participant today: it has no UIA identity version and no Gateway `evaluate_delegation` call. It does produce and have verified a PAP v0.1 package of one decision window through the pinned external verifier (#216, [docs/020](docs/020-pap-decision-window.md)), which is a verification result and not a trust verdict; participant identity, delegation and a registry are `Planned`, and [docs/012](docs/012-federation-boundary.md) records the exact gap.

The [federation map](https://github.com/agent-federation/.github/blob/main/docs/federation/README.md) shows where the projects connect, the [integration status](https://github.com/agent-federation/.github/blob/main/docs/federation/status.md) says what is pinned and gated today, and the [join path](https://github.com/agent-federation/.github/blob/main/docs/federation/join.md) explains how a repository or an agent instance becomes a participant.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows. If you are a person reading this without an agent, start with [docs/006-deployment.md](docs/006-deployment.md); the manual path is there, and setup is still the shorter one.

## Documentation

The numbered documents are design records with stable IDs, not a reading order. [docs/README.md](docs/README.md) is the full index; this table is the short version.

| If you want to... | Start with | Then |
|---|---|---|
| See what a capability does | [Capability pages](docs/features/README.md) | The design record linked from that page |
| Understand the idea | [000 Philosophy](docs/000-philosophy.md) | [001 Domain model](docs/001-domain.md), [007 Architecture](docs/007-architecture.md) |
| Run it | [SETUP.md](SETUP.md) | [006 Deployment](docs/006-deployment.md) |
| Operate it | [002 Authorization](docs/002-authorization.md) | [005 Panel](docs/005-panel.md), [010 Management API](docs/010-management-api.md), [015 Mutation guard](docs/015-configuration-mutation-guard.md), [016 Reviewer workflow](docs/016-reviewer-workflow.md) |
| Extend it | [008 Cookbook](docs/008-cookbook.md) | [004 Prompts](docs/004-prompts.md), [009 Organization scope](docs/009-organization-scope.md), [011 Telegram Source](docs/011-telegram-source.md) |
| See the evidence and limits | [012 Federation boundary](docs/012-federation-boundary.md) | [013 Decision export](docs/013-decision-export-contract.md), [014 Diagnostics](docs/014-s1-readonly-diagnostics.md), [design records](docs/design/), [experiments](docs/experiments/), [runbooks](docs/runbooks/) |
| Read the full index | [docs/README.md](docs/README.md) | — |

## Development

`pnpm check` runs the typecheck, the tests and the build. The runtime needs Node `^24.22.3 || >=26.13.1` and DSH `^0.3.0-rc.4`; see `package.json` for the exact ranges. While working, run one test file with `pnpm exec vitest run tests/<file>.spec.ts`; on a shared host cap the test workers (`--maxWorkers=2`) instead of running everything in parallel.

## License

[MIT](LICENSE)
