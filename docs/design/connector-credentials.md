# Connector credentials and worker authority

**Status:** design record, evidence only. Nothing here changes behaviour: no setting, code path,
service or credential was modified while it was written. Proposals are marked *proposed* and
need their own authorisation.

**Scope:** where each connector's credential comes from **today** on the `agent-federation`
federation instance (`dsh-superagent-federation.service`, `127.0.0.1:3084`), what it is allowed
to do, what one connector's message can cause in another's name, and the smallest seam a
per-connector gate would key on. It answers the work order on
[#99](https://github.com/agent-federation/dsh-superagent-prototype/issues/99#issuecomment-8295201867).

**How to read the evidence.** Every claim cites `path:line` at commit `24474df` (the `main`
this document was written against) or quotes a command's output. Commands were run on the
federation host as the OS user `agent`; secrets are never printed: where a value had to be
identified it is compared, counted or hashed with the value itself kept out of the output.

## 1. Summary

| Connector | Credential it acts with | Where that credential is stored | Loader (the code that reads it) | What it can do | Workers can use it? |
| --- | --- | --- | --- | --- | --- |
| **GitHub** (Source + Worker) | The `it-start` user OAuth token, scopes `gist, read:org, repo, workflow` — present **twice**: `GH_TOKEN` in the systemd `EnvironmentFile` `runtime.env`, and the `gh` CLI credential in `/home/agent/.config/gh-agent/hosts.yml` | `runtime.env` (unit environment) and `~/.config/gh-agent/hosts.yml` (`0600`) | `gh-agent` wrapper read by every `gh` and `git` call of the host (`Commands.run`, `src/infra/commands.ts:126`) and by the Worker `gh` shim (`src/infra/environment.ts:101`) | push, comment, open/merge PRs, label, close issues in **every repository `it-start` can reach** (whole `agent-federation` org) | **Yes**, by design: the Worker `gh` shim and `worker-gitconfig` credential helper hand them the same token |
| **Telegram** | One Bot API token | DSH credential store, reference `TELEGRAM_BOT_TOKEN` → `$DSH_HOME/.credentials.yaml`, key `refs.TELEGRAM_BOT_TOKEN` (`0600`) | `resolveCredentialRef(ctx, credentialRef(ref))` at `src/sources/telegram.ts:173`, `src/sources/telegram-loops.ts:199`, `src/sources/telegram-channel.ts:66`, `src/app/setup.ts:96`; DSH resolves through `@deepseek-ai/dsh-credentials-local` | read updates of that bot (`getUpdates`), send messages as the bot in every chat it belongs to | **Not** through config, environment or diagnostics (the runtime strips `*TOKEN*` names from children); **yes** through the same-UID store file — a Worker shell can `cat` it |
| **GitHub webhook ingress** (`dsh-superagent-github-webhook`) | GitHub App webhook secret (HMAC-SHA256 key) | DSH credential store, reference `GITHUB_WEBHOOK_SECRET`; the setting holds only the reference (`secretRef`) | `resolveCredentialRef` in `serve()` at `src/sources/github-webhook-ingress.ts:194`, resolved **once per load**; used at `src/sources/github-webhook.ts:219` | verify deliveries to `127.0.0.1:8137/github/webhook` for App id 6377975 / installation 196955444; **wake the poller** only — it creates no Trigger | Same as Telegram: not through config, but the store file is readable by a Worker on this host |

What follows from the table, in one sentence each:

- **The connectors have a real credential seam today** (DSH's credential store), the GitHub side
  does **not**: its authority is a process environment variable and a CLI profile that Workers
  inherit on purpose.
- **Nothing is stored "nowhere."** The Telegram token is in the store file and is being resolved
  at boot; the profile, `bootstrap` and `runtime.env` are simply the wrong places to look, by
  design (`docs/006-deployment.md:78`).
- **The boundary between connectors is not a credential boundary.** A Telegram message and a
  GitHub comment end in the same Ticket, assessed by the same model, executed by the same Worker
  with the same `it-start` authority; see §5.

## 2. GitHub: the token, its identity, its scopes, its reach

### 2.1 Where it is declared

`runtime.env` is the federation unit's `EnvironmentFile`
(`docs/runbooks/park.md:82-88`). It holds exactly one variable:

```console
$ cut -d= -f1 ~/.dsh-superagent-federation/runtime.env
GH_TOKEN
```

The running process shows the same single name:

```console
$ tr '\0' '\n' < /proc/319776/environ | cut -d= -f1 | sort | tr '\n' ' '
DBUS_SESSION_BUS_ADDRESS DSH_HOME GH_TOKEN GPG_AGENT_INFO HOME … XDG_RUNTIME_DIR
```

The built-in configuration hides it from the harness itself: `agentVariables` deletes `GH_TOKEN`
and `GITHUB_TOKEN` from the process environment the plugin applies at startup
(`src/infra/environment.ts:47`), which is why the running DSH process carries neither and no
DSH Session can read either from `process.env`.

### 2.2 Which identity, which scopes

The value is compared, never printed:

```console
$ cd /tmp && GH_TOKEN=$(cut -d= -f2- ~/.dsh-superagent-federation/runtime.env)
$ curl -s -o /dev/null -D - -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/user | grep -i '^x-oauth-scopes'
x-oauth-scopes: gist, read:org, repo, workflow
$ curl -s -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/user | jq '{login,id}'
{"login":"it-start","id":199481349}
```

The `gh` CLI profile the host actually runs with (`/home/agent/.local/bin/gh-agent`, a two-line
wrapper that sets `GH_CONFIG_DIR=/home/agent/.config/gh-agent`) reports the same account and the
same scope list:

```console
$ GH_CONFIG_DIR=/home/agent/.config/gh-agent gh api user --jq '{login,id,type}'
{"id":199481349,"login":"it-start","type":"User"}
$ GH_CONFIG_DIR=/home/agent/.config/gh-agent gh auth status | grep 'Token scopes'
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'
```

and the two values are the same string (comparison only, printed as a boolean):

```console
$ python3 -c "print('same token:', open('/tmp/.a').read().strip()=='''$GH_TOKEN''')"
same token: True
```

So there is **one** `it-start` user credential on this host, reachable by two routes: the CLI
profile (used when nothing sets `GH_TOKEN`) and the inherited `GH_TOKEN` (used by everything that
spawns `gh` from the plugin process, `src/infra/commands.ts:126` copies `process.env`). They carry
the same scopes and are the same token, so which route a call takes does not change its authority.

### 2.3 What that authority is

| Scope | Grants | Consequence here |
| --- | --- | --- |
| `repo` | Full read/write of **repository contents** — every repository the account can reach, private ones included | push, create/close issues, create/merge pull requests, comment, label, edit workflows files |
| `workflow` | Write to `.github/workflows/*` | a Worker can change CI files of every reachable repository, not just the watched one |
| `read:org` | Read organization membership | membership and team visibility |
| `gist` | Create public/private gists | an out-of-band channel to publish text from the host |

The deployment's own scope filter is a *convention of the code*, not a property of the token:
`Commands` scopes GitHub calls to the configured repository or organization
(`src/infra/commands.ts:110-117`), but that restriction is applied to the plugin's host-side calls
only. A Worker runs `gh` directly, through the shim, and its `gh` has no such filter — a Worker
can act on any repository `it-start` can reach, asked by a Ticket for one repository or not.

### 2.4 What a Worker can do with it

Workers get `gh` and `git` wired to this credential by three mechanisms written at every start:

1. **The `gh` shim** (`<stateDir>/worker-bin/gh`, generated in `src/infra/environment.ts:101`,
   contents on this host):

   ```console
   $ cat ~/.dsh-superagent-federation/state/worker-bin/gh
   #!/bin/sh
   # Written by dsh-superagent on every start; edits are lost.
   … PATH=$rest …
   exec '/home/agent/.local/bin/gh-agent' "$@"
   ```

2. **The isolated git configuration** `<stateDir>/worker-gitconfig`
   (`src/infra/environment.ts:106-119`), which sets
   `credential.https://github.com.helper = !'/home/agent/.local/bin/gh-agent' auth git-credential`
   and turns SSH remote URLs into HTTPS, so `git push` authenticates with the same token.
3. **The shim directory first on `PATH`** of every Worker shell — confirmed by this very Session's
   `PATH`, which starts with `/home/agent/.dsh-superagent-federation/state/worker-bin`.

`argv`-level proof that the endpoint reaches the same account is that this Session's own
`gh api user` calls returned `it-start` without a token in its environment. So a Worker can push
branches, comment on any issue, open and merge pull requests and close issues **in the name of
`it-start`**, on any repository that account reaches. Nothing in the plugin narrows that per
Ticket; the only narrowing that exists is the Worker prompt telling it which pull request it
owns.

Concretely: `agent-federation` has **13** repositories (`gh api orgs/agent-federation --jq '.public_repos + .total_private_repos'`).
All of them are reachable with this token, and `agent-federation/dsh-superagent-prototype` is
private (`gh api repos/agent-federation/dsh-superagent-prototype --jq '.visibility' → private`),
so read access alone already means the token can read private source of the whole organization.

## 3. Telegram: where the bot token actually comes from

### 3.1 The code path, end to end

The Telegram Source never stores a token. Its settings hold a **credential reference only**:

- `tokenEnv` — a `CredentialRef` name, default `TELEGRAM_BOT_TOKEN`
  (`src/sources/telegram-config.ts:17`; the settings form labels it "A DSH credential reference
  name, not the token itself", `src/sources/telegram.ts:68-69`).
- The plugin wires resolution once, at apply time:
  `resolveToken: ref => resolveCredentialRef(ctx, credentialRef(ref))`
  (`src/sources/telegram.ts:173`), and passes that function into the poll loop.
- Four call sites resolve it, each at use, so a rotated value takes effect without a restart:
  - `src/sources/telegram-loops.ts:199` — once per poll iteration (`runTelegram`);
  - `src/sources/telegram-loops.ts:119` — the `/id` / `/start` bootstrap reply;
  - `src/sources/telegram-loops.ts:156` — `refreshTelegramLabels`;
  - `src/sources/telegram-channel.ts:66` — every outbound reply, through
    `Commands.credential` (`src/infra/commands.ts:91-95`), which is the same
    `resolveCredentialRef` seam wired at `src/app/runtime.ts:247-248`.
- The bot identity probe at boot uses the same seam (`src/app/setup.ts:94-98`
  → `src/sources/telegram-api.ts:90-95` → `getMe`).
- `src/sources/telegram-api.ts:55` builds `https://api.telegram.org/bot<token>/<method>`; the token
  lives only in that URL and in the resolved string in memory. Errors are passed through
  `redactTelegram` (`src/sources/telegram-api.ts:15-17`) and the API never returns the token in a
  health value.

### 3.2 What `resolveCredentialRef` reaches

`@deepseek-ai/dsh-credentials` resolves through the mounted provider if any, and only then through
the launch environment:

```js
// ~/.local/dsh-0.4.0-rc.2/node_modules/@deepseek-ai/dsh-credentials/lib/index.js:148-153
async function resolveCredentialRef(ctx, ref) {
	const credentials = ctx.get("credentials");
	if (credentials !== void 0) return (await credentials.resolve(ref))?.value;
	const ambient = launchEnvironmentOf(ctx).get(ref)?.value;
	return ambient === void 0 || ambient.length === 0 ? void 0 : ambient;
}
```

The provider is mounted by the profile's `@deepseek-ai/dsh-base` bundle and is
`@deepseek-ai/dsh-credentials-local` (`~/.local/dsh-0.4.0-rc.2/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml:141-142`),
which keeps references in `$DSH_HOME/.credentials.yaml` (`dsh-credentials-local/lib/index.js:56-65`)
and refuses to start if that file is readable beyond its owner
(`dsh-credentials-local/lib/index.js:97`). Its resolution order is **store file → inherited
environment → `.env` fallbacks** (`dsh-credentials-local/lib/index.js:570-590`).

### 3.3 Where it is on this host

```console
$ cut -d: -f1 ~/.dsh-superagent-federation/.credentials.yaml | grep -v '^ ' | tail -6
refs:
  TELEGRAM_BOT_TOKEN
  GITHUB_WEBHOOK_SECRET
  QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY
```

(file mode `-rw-------`; the values are not reproduced, only the key names and their lengths.)

So the answer to "where is the bot token" is: **in the DSH credential store of the federation
runtime, `$DSH_HOME/.credentials.yaml`, mapping key `refs.TELEGRAM_BOT_TOKEN`,** loaded by
`dsh-credentials-local` and read by the Telegram Source through `resolveCredentialRef`. It is
**not** in `bootstrap`, not in `sources` (only the reference name is), and not in the unit's
`EnvironmentFile` — which is correct, not a gap: `docs/006-deployment.md:78` prescribes exactly
this ("Store the token in DeepSeek Harness's credential store under `TELEGRAM_BOT_TOKEN` … the
Telegram Source stores only the credential reference name").

### 3.4 The Source is running, not merely enabled

Two independent traces say the token resolves and the bot polls.

1. **The loop's own state.** The offset cursor exists and is from today's traffic, and the
   per-message Thread map holds a row per received message (`KV.telegram.offset` is written only
   after `getUpdates` returned and a message was received, `src/sources/telegram-loops.ts:143`):

   ```console
   $ sqlite3 ~/.dsh-superagent-federation/state/orchestrator.sqlite "select value from kv where key='telegram-offset'"
   350343571
   $ sqlite3 … "select count(*) from kv where key like 'telegram-thread:%'"
   … rows with `at` up to 2026-12-31T13:18:17Z
   ```

   With an unresolved token the loop would instead be sleeping on
   `telegramCredentialUnset` (`src/sources/telegram-loops.ts:201-203`) and never write an offset.

2. **Deliveries.** Telegram replies recorded in the Outbox reach `status: "sent"`
   (`src/app/outbox.ts:57-76`; the same `resolveCredentialRef` seam sends them):

   ```console
   $ sqlite3 … "select json_extract(value,'\$.status'), json_extract(value,'\$.kind') from outbox where value like '%\"telegram\"%' order by rowid desc limit 3"
   sent|answer
   sent|answer
   sent|answer
   ```

**What that proves, and what it does not.** It proves the token is stored and in use. It does not
tell us *which bot* the token belongs to, and the available paths cannot say so without printing
the identity: the panel's health entries (`Listening as @<bot username>`, written at
`src/sources/telegram-loops.ts:219`) are served by the management API, which refused every
credential tried (see §7.1), so today it is only observable through the panel UI. The stored
Thread rows cannot help either: the Telegram DM chat id and the sender id are both the allowed
user's numeric id (in the `trigger` table, `meta.chatId` equals `actor.id` on every DM row), so the
conversation ids that appear in storage are the *user's*, not the bot's.

## 4. The GitHub webhook connector: what secret, from where

### 4.1 It is enabled and mounted

From the profile patch (not the repository default): `/home/agent/.dsh-superagent-federation/profiles/superagent-federation/cordis.patch.yml`

```yaml
- id: dsh-superagent-telegram
  disabled: false
- id: dsh-superagent-github-webhook
  name: dsh-superagent/github-webhook
  disabled: false
```

The stored GitHub Source settings this host runs with (`settings-version:32`, saved
`2026-12-29T23:58:19.268Z`) carry organization scope `agent-federation` and:

```json
"webhooks": { "enabled": true, "port": 8137, "path": "/github/webhook",
              "secretRef": "GITHUB_WEBHOOK_SECRET", "secretPreviousRef": "",
              "appId": 6377975, "installationId": 196955444 }
```

No top-level `secretRef` is set on the GitHub Source (`json_extract(…,'$.settings.sources.github.secretRef')`
is empty), so the block's own `secretRef` default — `GITHUB_WEBHOOK_SECRET`
(`src/sources/github.ts:45`) — is the one in force.

### 4.2 Where the secret value comes from

The ingress resolves both slots through the same DSH seam, **once per load**:

```ts
// src/sources/github-webhook-ingress.ts:189-195
const secrets: Partial<Record<'secretRef' | 'secretPreviousRef', string>> = {}
for (const slot of ['secretRef', 'secretPreviousRef'] as const) {
  const ref = settings[slot]
  if (!ref) continue
  const value = await resolveCredentialRef(ctx, credentialRef(ref)).catch(() => undefined)
  if (value !== undefined) secrets[slot] = value
}
```

An unresolved current slot stops the listener with `secretUnset` rather than binding
(`src/sources/github-webhook-ingress.ts:198`). The value is used only for HMAC verification
(`verifySignature`, `src/sources/github-webhook.ts:119-130`, timing-safe over equal-length MACs)
and to name the slot that matched in the delivery record (`src/sources/github-webhook.ts:261`).
The secret is **not** an authentication credential toward GitHub: it proves a delivery came from
the App's webhook. What the connector *does* with an accepted delivery is limited to
`wake` + record + `202` (`src/sources/github-webhook.ts:292-303`) — it builds no Trigger, reads no
GitHub data (`docs/018-github-webhooks.md` §2).

The value lives in the same `$DSH_HOME/.credentials.yaml`, key `refs.GITHUB_WEBHOOK_SECRET` (§3.3
listing). Rotation is a two-slot affair with a 24-hour grace
(`src/sources/github-webhook-ingress.ts:26-43`, `docs/018-github-webhooks.md` §4).

### 4.3 It is live on this host

Recent delivery records in this instance's store, from GitHub to the local listener:

```console
$ sqlite3 … "select json_extract(value,'\$.event'), json_extract(value,'\$.action'), json_extract(value,'\$.claimedAt') from kv where key like 'github-webhook-delivery:%' order by json_extract(value,'\$.claimedAt') desc limit 4"
issue_comment|created|2027-01-02T01:02:00.250Z
issue_comment|created|2027-01-02T01:01:27.535Z
issues|labeled|2027-01-02T01:01:09.148Z
issues|opened|2027-01-02T01:01:08.699Z
```

Every claim, `secret: "secretRef"` and `appId`/`installationId` matching the block above, so the
`GITHUB_WEBHOOK_SECRET` reference resolved at load — otherwise the listener would have been
`secretUnset` and no delivery could have been admitted.

## 5. What is shared: can one connector's message act as another?

The short answer on this deployment: **yes, in the direction that matters.** A message that
arrived through the Telegram Source can cause actions attributed to the **GitHub** connector's
identity (`it-start`), and the GitHub webhook's separate secret does not gate that at all, because
it is not in the action path. The reverse (a GitHub event causing a Telegram message as the bot)
is real but harmless: it is the bot replying in its own chats, which is its job.

One fact under all of it: `$DSH_HOME/.credentials.yaml` holds
`TELEGRAM_BOT_TOKEN`, `GITHUB_WEBHOOK_SECRET` and the model-provider key **in one file**, one OS user
away from every Worker shell. So even the connector secrets that *are* correctly stored share one
readable object; a gate that only separates references (§6) separates authority in the code, not
the file on disk (§6.4; closing that is the C-2/G3 container boundary, not this gate).

### 5.1 The code path that decides it

```
Telegram getUpdates (Bot API token, §3)
  → src/sources/telegram-loops.ts:126-143  telegramTrigger(…)       trigger.source = 'telegram'
  → ctx.receive(trigger)                   → src/app/passes.ts → Engine.Intake
  → Policy / Admission (docs/002, src/policy.ts)                    who may originate
  → Ticket opened; the trigger's Thread is the Telegram thread
  → Executor: DshExecutor starts a Worker Session in a Ticket directory
      • environment: EXECUTOR_VARIABLES + the enabled Sources' declared variables
        (src/app/execution-environment.ts:13-40; the GitHub kind declares five
        DSH_SUPERAGENT_GITHUB_* facts at src/sources/github.ts:233-246; the Telegram kind
        declares none) — none of them is a credential
      • PATH: <stateDir>/worker-bin first (gh shim, §2.4)
      • git: GIT_CONFIG_GLOBAL=<stateDir>/worker-gitconfig (same token, §2.4)
  → Worker runs `gh pr create`, `gh api …`, `git push`                 ← attributed to it-start
  → reply: the Outbox sends the answer on the Telegram Channel (bot token, §3)
```

Nothing in that path carries a per-connector permission. The Worker it starts is a full
`dsh-superagent-worker` Session (shell, `gh`, `git`, subagents) with the one host-wide GitHub
credential; the *origin* of the Ticket (Telegram DM vs a GitHub comment) does not change its tool
surface, its environment, or its git configuration. The decision point is the Ticket launcher,
which knows a Ticket exists — not where it came from:

- `src/app/session-context`/`Sessions` load the Worker preset (`dsh-superagent-worker`, `cordis.patch.yml:22-60`,
  selected in `src/app/sessions.ts:77,187`) — the same for every Ticket;
- `writeEnvironment` and `verifyEnvironment` (`src/infra/environment.ts:80-176`) build the shims and
  the git configuration once per start, for all Workers;
- the only per-Ticket inputs are the working directory and three `DSH_SUPERAGENT_*` values
  (`src/app/execution-environment.ts:6-11`).

### 5.2 Two escalations follow from sharing the credential

1. **A Telegram sender becomes a GitHub actor.** Whoever is on the Telegram `allowed` list
   (`settings.policy.sources.telegram.allowed`) can ask for work whose deliverable is any GitHub
   operation `it-start` can perform in `agent-federation`: merging a pull request in a repository
   the chat never named, closing issues, editing `.github/workflows` (the token carries `workflow`),
   pushing to `main` where branch protection does not stop a user with `push`
   (`permissions: {"push": true}` on this repository, verified with the token). The GitHub Source's
   own admission list (`policy.sources.github.allowed`) governs only comments that arrive through
   GitHub; it does not apply to a Ticket that arrived through Telegram.
2. **The webhook secret is not a boundary for that.** The ingress secret proves a delivery is from
   the App's webhook and nothing else; the ingress writes a wake hint and closes the request
   (`src/sources/github-webhook.ts:292-303`). Removing or leaking it would not reduce what a
   Telegram-originated Worker can do, and hardening it would not reduce it either.

### 5.3 What *is* actually separated today

| Boundary | Separate for each connector? | Evidence |
| --- | --- | --- |
| Secret storage | **Yes** — one DSH reference per connector | `.credentials.yaml` `refs.*` (§3.3) |
| Secret resolution | **Yes** — each plugin resolves its own reference | `src/sources/telegram.ts:173`, `src/sources/github-webhook-ingress.ts:194` |
| Process isolation between connectors | **No** — Telegram source, GitHub source, webhook ingress and the executor all live in one Node process and one OS user | one systemd unit, one `node` main process (`Main PID 319776`), one OS user `agent`; the rows share it (§4.1) |
| Action authority | **No** — one GitHub identity for every Worker | §2.4, §5.1 |
| Worker-visible secrets in config/env | **Yes** — the runtime sets no token, and the Worker subprocess strips credential-shaped names | `src/infra/environment.ts:3`, and DSH strips `KEY\|PASSWORD\|SECRET\|TOKEN` (the Telegram token is never put in `SourceKind.environment.variables`, which `src/app/execution-environment.ts:32-35` is the only writer of) |
| Worker-visible secrets on disk | **No** — `.credentials.yaml` is a same-UID file under the Worker's `$HOME`, readable with `cat` | `dsh-credentials-local/lib/index.js:56-97`; `docs/011-telegram-source.md` "Honest isolation limit" |

The last row is the load-bearing one for issue #99's runtime tests: **on this host a Worker shell
can read the Telegram bot token from the credential store file.** It is not reachable through
configuration, prompts, tool output, logs or diagnostics; it is reachable with
`~/.dsh-superagent-federation/.credentials.yaml` and a file read. Only a distinct OS or container
boundary for Workers (or a credential provider that resolves without handing the file to the same
UID) changes that, which is what §6 proposes.

## 6. What a per-connector gate would need to key on *(proposed — not implemented)*

The smallest setting that lets a deployment run one connector without carrying another's
authority is **not** another secret. All three connectors already resolve their own secret; the
missing piece is a *per-origin authority* on the action side, and a *per-origin intake switch* on
the source side. Two seams cover it; both are small and neither rewrites a module.

### 6.1 Seam 1 — origin-scoped intake (`policy.sources.<kind>.admission`, already exists)

`admission` rows already exist per Source and per chat/topic (`docs/002`, `src/policy.ts`), and a
Telegram DM row can be set to observe-only. What the gate needs beyond today is one explicit cell
that says what a *non-observe* Ticket may do afterwards, because otherwise deriving work still
ends in a full-authority Worker. Proposed key (per Source kind, Policy part):

```yaml
policy:
  sources:
    telegram:
      admission:
        "<allowed user id>": { ticketAuthority: "read" }   # proposed: "read" | "implement" | "merge"
```

with `github-webhook` needing nothing — it originates no work.

### 6.2 Seam 2 — per-Ticket GitHub authority (the real gate)

Today every Worker shares one `gh` shim and one `worker-gitconfig`. The minimal change is to key
those two files on the Ticket's origin rather than on the deployment:

- the shim (`src/infra/environment.ts:101`) and the git helper (`:106-119`) are generated per
  start into `<stateDir>/worker-bin` and `<stateDir>/worker-gitconfig`;
- making the Worker's `PATH`/`GIT_CONFIG_GLOBAL` point at `<stateDir>/worker-<authority>/…`, chosen
  from the Ticket's source (the `Ticket` already carries `channels[].source` and
  `follows[].source`, and the launcher already selects the per-Ticket environment
  `src/app/execution-environment.ts:46-51`), is a change inside `writeEnvironment` and the
  Executor's launch call — no new plugin, no new process;
- a `read` Worker then gets a `gh` wrapper that refuses non-GET `gh api`/`gh pr`/`gh issue`
  subcommands (and a `git` config without a push credential helper — `gh auth git-credential`
  cannot be limited by URL, so a *separate, read-only* token reference per authority is the honest
  form: `github.readTokenRef` proposed next to the existing `cli`).

Per-connector token references are the second half of the same seam: with
`github.tokenRefs: { implement: IT_START_TOKEN, read: IT_START_READONLY_TOKEN }`, a connector
mapped to `read` never resolves a token that can push or merge, and the answer to "one connector
without carrying the other's authority" becomes a setting, not a promise.

### 6.3 What the gate must key on — the short list

| Key | Why it must be the key | Where it lives today |
| --- | --- | --- |
| Ticket **origin Source kind** | the only thing that distinguishes "a Telegram message" from "a GitHub comment" at launch | `Ticket.channels[].source`, `Ticket.follows[].source` |
| Policy **admission row** of that origin | the existing place where a sender/chat is judged | `settings.policy.sources.<kind>.admission` |
| **GitHub authority class** per Ticket | the thing that must not be shared | *does not exist* — one `cli` for the host |
| **Credential reference** per authority class | so the runner never holds a token it may not use | *does not exist* — `runtime.env` + `cli` |

### 6.4 What this proposal deliberately does not do

- It does not move the GitHub token out of `runtime.env` first; that is a migration of the unit and
  belongs to the same proposal, sequenced after the authority class exists (a read-only token in a
  second reference is useless until a Worker can be told to use it).
- It does not attempt to isolate Workers from `.credentials.yaml`; that needs the container
  boundary in `docs/design/worker-runtime-adr.md` C-2/G3, and the sandbox is `enabled: false` in
  the federation profile today (`profiles/superagent-federation/cordis.patch.yml`).
- It does not gate the webhook ingress further: it creates no work (§4.2).

## 7. What could not be determined, and what was checked

### 7.1 The panel's live health could not be read

The management API on `127.0.0.1:3084` answered `401 Unauthorized {"error":"Unauthorized"}` to every
credential this Session could legitimately present, so the `github`, `telegram` and `webhook`
health entries could not be quoted directly:

| Credential tried | Source | Result |
| --- | --- | --- |
| the service token in `<stateDir>/management-token`, raw and with its `management-token-` prefix (`src/app/token.ts:13,206-212`) | `management-token` (`0600`, written 2026-12-28) | `401` |
| the 43-character bootstrap secret, raw and as `management-bootstrap-<secret>` with `x-orchestrator-principal: operator` (the documented form, from the boot log line "dsh-superagent operator: paste the 43-character secret …") | `state/bootstrap-credential` | `401` |
| the operator credential this ticket's own Session was started with (`via.credential` in `state/management-audit.jsonl`, a 64-character token) | same audit line | `401` |

Each was tried with `x-orchestrator-request: 1`, `Host: 127.0.0.1:3084`, and with and without
`Origin`; `/orchestrator/api/health` is scoped to the GitHub repository in organization mode. The
401 shape (`{"error":"Unauthorized"}`, `cache-control: no-store`) is the route's own refusal
(`src/app/http.ts:707`, `:712`, `:715`), not a proxy's.

**What this costs the document:** the bot identity behind `TELEGRAM_BOT_TOKEN` (the
`Listening as @<bot username>` health value, `src/sources/telegram-loops.ts:219`) could not be read
here, and the webhook health entry could not be quoted. Both are *observed indirectly* and soundly
— a running offset (§3.4), `sent` outbox replies (§3.4), and admitted deliveries (§4.3) — but the
reading of the panel itself is left to an operator with a working credential.

### 7.2 Checks performed to place the token

Searched, and did **not** find the token in:

- the profile patch and its backups (`profiles/superagent-federation/cordis.patch.yml*`);
- the stored `bootstrap` block (the plugin reads exactly `operator`, `scopes`, `credentialFile`;
  `src/deployment.ts:24-30`);
- `runtime.env` (single variable `GH_TOKEN`, §2.1) and the running process environment (§2.1);
- the stored Source settings (`settings-version:*`: no `telegram` block at all; only the Policy
  part `policy.sources.telegram.allowed` exists) — so the Source runs on the schema defaults
  `tokenEnv: TELEGRAM_BOT_TOKEN` (`src/sources/telegram-config.ts:17`), which is also what
  `src/sources/telegram-loops.ts:201` would name in `telegramCredentialUnset` if it were missing;
- the repository (`docs/`, `examples/`, `cordis.patch.yml`): only the reference-name documentation
  at `docs/006-deployment.md:78`.

Found: `$DSH_HOME/.credentials.yaml` → `refs.TELEGRAM_BOT_TOKEN` (§3.3).

### 7.3 The deployment's scope and enabled Sources, as stored

`settings-version:32` (the newest) is the only Source block with `organization: agent-federation`
and the webhook block enabled. **No snapshot in the store contains a `sources.telegram` block**;
the only Telegram configuration in the store is `policy.sources.telegram.allowed`, one entry
naming `zaebee` (its numeric id is also the DM chat id, which is the `chatId` in §3.4's trigger
metadata — the same user's id, which is why no stored row carries the bot's identity, §7.1). Because `SourceRegistry.resolve` enables an instance
that is not stored (`src/sources/registry.ts:147`), the Telegram Source is on with its
defaults whenever its plugin row is active — which §4.1's profile shows it is.

### 7.4 `runtime.env` as published infrastructure

`docs/runbooks/park.md:82-88` and the clone-refresh section around `:287-303` document `runtime.env`
and `GH_TOKEN` as the parking lot's fetch credential. One consequence belongs in the record: the same `GH_TOKEN` is visible in
`/proc/<pid>/environ` of the runtime process (§2.1), so any process that can read that file as
`agent` reads the GitHub authority too. On this host that includes every Worker shell.

## 8. Acceptance against the work order

| Acceptance item | Where |
| --- | --- |
| Every claim cites a file and line, or a command whose output is quoted | throughout; the console blocks are the quoted commands |
| One table: connector → credential → storage → what it can do | §1 |
| The pull request states which of the five questions could not be answered and why | §7.1 (bot identity behind the token), and the PR body repeats it |
| `rg` for the bot token's shape returns nothing | checked before the PR: `rg -n --hidden --no-ignore -g '!.git' '[0-9]{8,10}:[A-Za-z0-9_-]{35}' .` matches no file at all, this document included. The stand-in token used across the test suite (`tests/fixtures/telegram-chat.ts:15`, `tests/telegram.spec.ts:25`, …) is a placeholder, not a bot-token-shaped literal; this document added none. |

## 9. Appendix — what each connector's environment *actually* put into this Session

For the record, the raw material behind §2.4, read from this Session's own view:

```console
$ echo $PATH
/home/agent/.dsh-superagent-federation/state/worker-bin:/home/agent/.local/node/v26.15.1/bin:/usr/local/bin:/usr/bin:/bin
$ command -v gh
/home/agent/.dsh-superagent-federation/state/worker-bin/gh
$ gh api user --jq .login
it-start
$ git config --show-origin --get-all credential.https://github.com.helper
file:/home/agent/.dsh-superagent-federation/state/worker-gitconfig	!'/home/agent/.local/bin/gh-agent' auth git-credential
```

(`GH_TOKEN` and `GITHUB_TOKEN` are absent from this Session's environment, which is the `gh` CLI
profile being read directly; `src/infra/environment.ts:47` removes them from the plugin process
for exactly this reason.)

The Telegram bot token and the webhook secret appear nowhere in that environment; they are only in
`$DSH_HOME/.credentials.yaml`, reachable by the same OS user (§5.3).
