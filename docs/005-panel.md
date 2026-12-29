# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Who the panel is, and what it can change

Above every page the panel says which credential this tab is using and what it may change. A tab opened fresh reads with the
instance's service credential, which may only read: the line says so, and every mutation control is unavailable with the
reason. The field beside it takes an **operator credential** — the 43-character secret in the file the deployment's
`bootstrap.credentialFile` names (the instance's startup log prints that path). The panel presents it as
`Authorization: Bearer management-bootstrap-<secret>` with `x-orchestrator-principal: operator`, on the reads that prove it
and on every mutation. It is held in this tab's memory only: never written to storage, never in the URL, never logged, and
gone after a reload. A credential the host refuses, or one without the issued form, is reported on the field and the panel
stays read-only instead of failing silently; a credential admitted without a mutation scope says so too, and its holder can
ask the deployment to issue one that has it (`docs/010-management-api.md`).

A save that widens what a Worker may run — `executor.directory`, `executor.prepare`, `executor.blockedCommands`, the Policy,
the accept mode, an enabled Source's configuration — is refused with `approvalRequired` until its operator says why (#342).
The panel asks for the reason in a dialog and resends the same save with it; the block's history then shows the approved save
with its reason, and the audit keeps the reason's digest. Canceling the dialog saves nothing.

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Source | Source state, setup problems and non-zero counts. A read-only instance scope card shows the effective GitHub mode, target, repository allow and deny lists, allowed senders, admission labels and panel URL; it marks the Source when it is off, notes that these lists and labels are admission controls only, and follows saved settings without a restart. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**. When the watcher observed a revert commit naming a Ticket's pull request, the Ticket row and page and its origin Trigger's disposition in the Thread timeline show **Reverted** (**已回滚**); the Ticket page links to the revert commit. This is an observational fact, not a notification. When a Ticket's Worker had capability denials, its page shows the counts by tool name and refusal class; only the tool name and refusal class are kept, never the denied path or other arguments.

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, task routing, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command. A change to the directory, the prepare command or the blocked commands asks for a reason when it is saved: those decide where a Worker runs and what it may run (#342).
  - Task routing has one switch and one route per task class: `coding`, `research`, `review` and `other`. **Coding** is the only class the host derives today: the Policy accepts a Ticket only for implementation work. **Other**, **Research** and **Review** are reserved rows the host has no way to decide yet, so leave them empty; a route there does nothing. An empty row, or routing switched off, keeps that class on the worker model, and a change affects Tickets accepted from now on — a Ticket that already stored its route keeps it. Only the panel may change routing; a tool-origin save is refused.
  - A Ticket's details show its **task class** and the **model route** it was created with, read-only.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
