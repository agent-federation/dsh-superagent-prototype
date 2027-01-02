# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready` | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| person / interrupted | The latest Assignment ended as `interrupted` by a runtime start that found no verifiably alive turn (#380) | Interrupted by a restart |
| person / stalled, timed_out | The latest Assignment ended as `stalled` or `timed_out` by a bound on its turn (#374), and no person's message reached the Ticket since | Stalled · Timed out |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`. An `interrupted`, `stalled` or `timed_out` Ticket starts a new Assignment when a person's message reaches it or someone retries it, as a `blocked` one does; nothing resumes any of them on its own. Automated Inputs, such as CI results, are recorded and held until then.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. Directories are created under the configured execution root, which defaults to `<stateDir>/work`.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The main Session uses `dsh-superagent-router`: no shell, filesystem, job, agent-instructions or filesystem skill discovery tools. It runs the application `orchestrator_*` tools and can load only runtime-registered `dsh-superagent-*` skills, so it has no local shell or file inspection. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset.

### Task routing

A Ticket carries a task class, derived by the host when it accepts the request and never by a model: `coding` when the settled direction established that implementation was requested, and `other` otherwise. The Policy accepts a Ticket only for implementation work — an assessment accepts only when the direction established it, and an explicit routing decision sets it — so in practice every accepted Ticket is `coding`, and `other`, `research` and `review` are reserved rows that no host selector fills yet. Routing changes which model runs the work and grants nothing, so it leaves the Policy version and every Mandate untouched.

With `executor.routing.enabled` on, the route of the Ticket's class is resolved once, at acceptance, and stored on the Ticket beside its worktree name and directory; the Ticket's Executor Session is created from it. A class without a route, and every Ticket while routing is off, uses `executor.model`. The stored route is what the Session was created with, so a later settings change never re-routes a Ticket: a retry, a resumed Ticket and a restart all reuse the route or the Session it created.

Every configured route, and the worker model, is resolved through the live provider on every save of the executor settings, whether or not that save changed it, so a route the provider has since dropped is refused there rather than at launch; the refusal names the setting, such as `executor.routing.tasks.coding`. If a stored route nevertheless fails when the Session is created, the launch fails and the Ticket reports `failed`; the host does not fall back to `executor.model`, because a quiet substitution would run the work on a model the operator did not choose.

### What bounds a Worker's in-process tools

The Worker preset mounts no filesystem tools, and `WORK_TOOLS` excludes `read`, `write`, `edit`, `read_image`, `glob` and `grep` for the Worker and every subagent (O3). A host-enforced capability guard still runs before every in-process tool: `orchestrator_read` may read only this Ticket and the resources an Executor has, the Worker's own Ticket-scoped `orchestrator_*` tools stay available, inter-agent tools and the web tools are refused (egress is default-deny; a later grant can add them), and a subagent beyond the depth limit is refused. The guard refuses the six file tools by name even if a local registration would shadow the inherited allowlist.

Subagent lineage is classified as a Worker descendant, a positively proven independent root, unresolved, or depth-exceeded. Unresolved and depth-exceeded agents are never left unrestricted: they get a capped guard for a Ticket workspace when one is visible, and no tools otherwise. A chain that exceeds the walk bound is denied.

The guard is a policy check in trusted code, not an OS boundary. It does not confine the shell, and until the execution sandbox lands the Worker's shell still runs with the host's authority. The deployment model states this limit; the guard is not described as isolation. Skill discovery keeps reading its host-configured roots, a bounded residual recorded in #35.

The main Session has a separate tool-surface boundary (B1 partial remediation): its router preset mounts no shell, filesystem, job controls, `agent-instructions` or filesystem skill provider, and its allow list keeps only `skill`, which loads runtime-registered skills. This is not OS isolation: the Main Session process still runs as the operator's OS user, and U16/B1 remain open.

Refused calls are counted for observation on the Ticket's bounded counter, by tool name and refusal class only: the denied path, pattern, resource and other arguments are never stored. Each Ticket keeps one counter record with at most 32 distinct tool entries, an overflow count for further names, and fixed refusal classes; repeated denials increment the counts without growing a history. A non-zero counter appears on the Ticket page; `GET state` includes only a compact total and per-tool aggregate from a bounded aggregate record that records every denial by tool name (up to 128 distinct tools, with further names counted in `other`, so `total` is the sum of tool counts plus `other`), while `GET tickets/:id` and `GET decisions/aggregate` include the per-Ticket counters. Recording is observational: it changes neither admission, decisions, nor the guard's allow/deny result or message.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents stop through the tree stop described below. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

### The bound on a turn

The installed DSH exposes no liveness for the runtime a Worker launches: `Agent.status` is the wrapper, and the job registry holds DSH's own jobs. A turn that stopped making progress is therefore recognised by its silence, and two bounds answer two different questions, asked in this order (#374):

- **silence** (`executor.stallTimeoutMinutes`, 30 by default): the wrapper still runs, nothing appeared in the Session for the bound, and no shell job or subagent holds the turn. That is the shape of a hung wrapper — the incident this bound answers: a command that had exited, no processes running, and a turn that reported `running` for forty minutes — and the Assignment ends as `stalled`.
- **budget** (`executor.turnTimeoutMinutes`, 180 by default): the turn has run for the bound since it began, whatever it did. A productive turn ends well inside it; one that never converges is cut, and the Assignment ends as `timed_out`.

Activity restarts the silence bound and nothing of the budget. A quiet turn a long foreground command is running is not stalled: the turn's start is under the bound either way, and a full test run is quiet in the Session for ten minutes and more. Background work holds the turn: a shell job or subagent that still runs is never a stall, including through the momentary `idle` DSH reports between a job ending and the turn waking again, and including the turn a launch starts while only a job it started is at work. A person's turn is never bounded: a turn a person's message began after the Assignment did, and the wait for one, is not work the runtime may cut.

The watcher that enforces both owns its timer. It starts once the turn's facts are recorded (a launch's first message, a wake after the previous turn ended, or a message that reached a turn already open), sweeps every fifteen seconds over the turns it follows, and never subscribes to its own worker's `agent/status`: a `loading` Session at startup and a momentary `idle` are no stall, and a wake is exactly what it must survive. A turn whose Assignment ended or was replaced ends the watch.

Ending a turn is one transaction: the Assignment ends with `stalled` or `timed_out` as its reason and records one report in the same word. A completion that races the bound — a timeout, a heartbeat, a background job's end — therefore finds an ended Assignment and changes nothing: no turn is ended twice, the slot is released once, and no Assignment is resurrected. What the turn left stops as an Assignment's end stops it: its shell jobs are killed and its subagents released without closing the tree. The Ticket stays open and waits for a person, as it does after `blocked`, and one report is relayed to the main Session.

The release is observable: the turn's report says which bound fired and after how many minutes, the Ticket shows `person / stalled` or `person / timed_out`, the aggregate it reports says the reason, and the slot the turn held leaves the load (`activeCount`, `GET capacity`, the overview) at once, so a quietly released turn cannot be mistaken for a quietly hung one.

Both bounds are settings of the executor block, so a panel save of a longer bound is a widening change: it needs the approval reason every widening save needs. The values are minutes between 1 and 1,440 (silence) and 1 and 2,880 (budget).

### Continuing a worker that paused

A worker may also stop of its own accord mid-work and report `waiting`, or be blocked, or be cut by one of the bounds above (`blocked`, `stalled`, `timed_out`). The Ticket stays open, and a person resumes it from where it stopped rather than from the issue: `POST tickets/:id/continue`, the `/continue <ticket>` chat command, the panel's **Continue**, or a main-Session call of `orchestrator_ticket_continue` (`#394`).

What the verb does: the Assignment that paused ends `continued`, and a new one starts under the same Mandate in the Ticket's own worktree, because the Session, directory and branch belong to the Ticket and every Assignment of it shares them. Its first Input is the worker's own last report, so its next turn begins from what was done. The route answers with the state it resumed and the count it spent.

What it admits and what it does not: `waiting`, `blocked`, `stalled` and `timed_out`, with no person's message on the Ticket's Threads since the report (that message began a turn of its own, so the worker is not paused where it stopped). `failed` stays `retry`'s, an ended Ticket takes neither, and an Assignment a restart recorded `interrupted` is left exactly as it is: a turn that did not survive a restart is not resurrected by this verb.

The bound: a Ticket may be continued `executor.continueBound` times (2 by default) without a report that changes its state in between. A report of another state, such as `progress`, starts the count over — even when a later report of the same Assignment, the pause itself, replaces it, which the Assignment records as `movedOn` — so a worker that makes progress and pauses again is not punished for it; a worker that keeps pausing for the same reason spends the bound and stops, and the refusal names the bound. That is deliberate: continuing is for a pause where the work stands, not for a loop.

Every report that stops the work also says what a person can do about it, in its summary: a `waiting`, `blocked`, `stalled` or `timed_out` report carries one line naming the ways to resume it (a work order on its Thread, `/continue`, and `/retry` where it applies), so a person who reads a correct, calm "paused mid-work" still knows the verb. A `failed` or working report carries none.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents stop as a whole tree: each descendant is interrupted, and any live local child's parked inbox is cleared so DSH settles and releases its activation; any completion turns their ends wake are dropped. This stops nested descendants without closing the worker tree's admission, so the worker Session stays loaded and can start subagents again in a later turn or Assignment. (DSH's `drainDescendants` is not used because it closes admission for the root Agent until that Agent leaves the registry.) The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the prepare command runs once with `sh` in the execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A typical command uses `git worktree` to create a checkout. A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

A deployment that prepares each workspace as a worktree of a shared base clone names that clone in the Execution settings (`baseClone`, an absolute path, with `baseBranch`, default `main`). Before the prepare command runs, the Executor compares the clone's `HEAD` with `refs/remotes/origin/<baseBranch>` and refuses the Assignment with the reason `workspace_base_stale` when its commit is an ancestor of that ref: a Worker is never handed a workspace from a base that predates the change its Ticket was dispatched for. The check never fetches — the comparison is with whatever the operator's own refresh left in the clone, and the refusal names the `git fetch --prune` and `git merge --ff-only` that make the Ticket preparable again. It also reads the clone's tracked changes (`git status --porcelain -z --untracked-files=no`) and names them, `(src/a.ts, src/dsh.ts, … and 2 more)`, in the same words `scripts/ops/refresh-base-clones.sh` puts on its journal line, because a clone left behind is usually a dirty one and the file to clean is the one step the operator needs (#406). Only the launch refusal carries them: `base_not_reference` refuses for the commits, and the guard reads the working tree without ever changing it. Before the comparison is acted on, the Executor removes from the clone's own Git configuration the `credential.*` and `http.*extraheader` keys a Worker's git would also read (#390): a base clone is the deployment's cache, not anyone's repository, and the runtime hands each Worker its own git configuration, so such a key in the clone came from a turn. One prepared worktree inherits the clone's common config, so such a key would otherwise reach every later Worker and refuse every later prepare, as it did on 2027-01-02. Each removal is logged as one line naming the file and the key, never the value, and a clean clone logs nothing; only those keys are removed, so a setting nobody listed is still refused by the check below. A clone whose configuration git cannot read, or whose key cannot be written away, fails the Ticket with `base_unrepairable` and the file named rather than preparing from a base nobody could check. A base clone is a *reference* only when its `HEAD` is exactly `refs/remotes/origin/<baseBranch>` (#339): a clone that is ahead of that ref, on a history that does not reach it, or at it but checked out on another branch is refused with its own reason, `base_not_reference`, because the prepare command builds the workspace from the clone's `HEAD` and such a base would silently start the next Ticket from commits, or from a branch, nobody dispatched. (A detached `HEAD` exactly at the reference is accepted: the workspace starts at the commit the reference names.) That refusal names the branch the clone is on (or that it is detached), its `HEAD`, the commit the base branch is at, and the checkout and fast-forward that make it the reference again. Nothing is refused when the clone, its `HEAD` or the remote-tracking ref is missing. A path that is missing or is not itself a Git repository fails the Ticket with its own reason, `base_clone_unusable`, because that is a configuration error rather than a stale base. A deployment that serves several repositories names one clone **per repository** instead (`baseCloneTemplate`, #317), because there is no single clone to name: `{repo}` in the template stands for the Ticket's repository name without its owner, so `baseCloneTemplate` `/home/me/src/{repo}` compares a Ticket in `acme/widgets` with `/home/me/src/widgets`. The name is expanded only from a Ticket whose own `DSH_SUPERAGENT_GITHUB_REPOSITORY` is a repository, `owner/name`, in the same grammar the GitHub Source applies, and only with the name part of it: a Ticket in one repository is never compared against another repository's clone, and a name that is not one directory name (`..`, `.git`) or a template that is not absolute names no clone. `baseCloneRoots` bounds where a template may expand: when it is set, an expansion outside every root is a configuration error (`base_clone_unusable`) rather than a clone compared by accident. A set `baseClone` wins over the template, since a deployment that names one clone prepares every Ticket from it.

A deployment that names neither setting prepares exactly as before, and the guard is off: the Executor logs one line at startup saying so, naming the settings, and nothing per Ticket. A deployment that turns the guard on logs one line instead naming which repositories it covers and which it does not. With a single `baseClone` that list is the repository of a repository-mode Source, or the allow-list (less the deny-list) of an organization-mode one, each with the clone it resolves to, and — in organization mode — the statement that repositories the allow-list does not name are not covered. A template covers every repository a Ticket can name, so when the Source names no repository at all (an organization-mode Source with an empty allow-list) the line says that instead of reporting no coverage: each Ticket's repository is covered through the clone `{repo}` names for it, guarded while that clone is a Git repository and refused with `base_clone_unusable` when it is not (#326). A Ticket in a repository that is not covered is prepared exactly as its prepare command says.

A prepare command must handle a Ticket without a GitHub repository, such as a Telegram or Feishu Ticket in organization scope: `DSH_SUPERAGENT_GITHUB_REPOSITORY` is empty then. Guard it before deriving a clone path or passing it to git, for example `r="$DSH_SUPERAGENT_GITHUB_REPOSITORY"; [ -n "$r" ] || exit 0`. Without the guard, a target such as `$HOME/src/${r#*/}` collapses to `$HOME/src` and cloning fails because that path exists. A no-repository Ticket keeps its Ticket directory as the workspace; the worker's file tools are bound to it, so it reaches repositories through `gh` or the shell. The prepare command stays operator-configured; the Executor supplies no repository.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository the Source watches, `owner/name` |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

Ticket-specific values come from its directory and originating Trigger. Other values come from the current deployment settings. A Ticket-specific variable can be empty: in organization scope `DSH_SUPERAGENT_GITHUB_REPOSITORY` is empty for a Ticket that did not start on a GitHub thread, so a prepare command must not assume it names a repository. Variables of a Source that is not enabled are absent. Execution environment settings (the ticket directory, the prepare command and the blocked commands) change only through a management save that cites the approval reason, which is stored with the revision and recorded as its digest; text sent to the main Session cannot change the configured shell command.

Workers reach GitHub through the agent account's `gh` and Feishu through the bot's `lark-cli`. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

## Merging

Auto-merge is governed by the **Delivery requirements** prompt. The host has no merge-specific decision logic.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Pull requests

A Ticket follows the pull request it started from once its Executor reports it. It also follows each pull request opened from its branch once reported by the Executor or found by the GitHub Source. Reopened pull requests are followed again.

The Ticket records its branch when its Workspace is prepared, before its Worker runs, and the GitHub Source looks that branch's open pull requests up itself. Only a pull request the listing names is claimed: a branch that was pushed but whose listing names none is a "not yet", and the next round looks again (#377). The pull request it finds, still open, is followed as reported ones are, and remembered on the Ticket. When a pull request whose branch an open Ticket holds that way merges, the Source asks the deployment's clone — `executor.baseClone` or `executor.baseCloneTemplate` — whether the branch is there, and follows the pull request for the Ticket even though nothing reported it, so a Worker's own pull request ends the Ticket with the merge, reported or not, without a person stopping anything. A pull request closed without merging is not that end: it may be a draft the Worker abandoned, and the Ticket goes on with what its Worker reports.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The Executor model applies only when a Session is created; an existing Session keeps its model.
### Restart

At startup, a running Assignment whose followed Threads have all closed with its work finished, or whose worker Session no longer exists, is stale: it ends with an explicit reason (`threadMerged`, `threadClosed`, or `sessionMissing`), its Ticket stays open and idle, and one line is logged for that Ticket. A closed followed Thread whose work is still unfinished (see `Tickets.unfinished`, including work resumed after the close in a later Assignment) does not end the Assignment for the Thread reason: with its Session it uses normal restart recovery, and without its Session it ends as `sessionMissing`. Other running Assignments are decided by whether a turn of them verifiably survived the runtime (#380). The worker's turn records itself on the Assignment (its start, the last message of its own that reached it, and the end the runtime that ran it recorded), and a turn the runtime recorded ending after it began is one a process outlived the restart: its worker is stopped, and the Assignment ends with "host restarted" and a new one starts with a recovery note that tells the Executor to check its directory, git history and GitHub before repeating any outside action, oldest Ticket first. A turn no runtime recorded ending did not survive: its Assignment ends with `interrupted`, nothing starts for it, its slot is released, and the Ticket stays open, shown as `person/interrupted` in the panel and `/status`, until a person's message or Source Input starts a new Assignment there. The installed DSH exposes no liveness for the tools a worker runs (an Agent's status is the wrapper, and the job registry is DSH's own jobs), so the record is the evidence the rule uses.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.
