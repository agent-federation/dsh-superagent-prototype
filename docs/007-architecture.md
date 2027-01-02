# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[DshExecutor]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the state directory, opens the Store and builds each component. If construction fails, it closes the Store and releases the lock.

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, starts Policy syncs, reconciles stale running Assignments and resumes interrupted ones, and starts passes and effects. `ready` marks completion of startup.

Shutdown cancels turns, waits for passes, effects and agents, restores the process environment, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into main-Session messages. `eventNotice` handles domain notices; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareTicket`, `now` and `emit`.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions and first Assignment, the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes, resume and the messages a resume refuses, retry, restart, stop and end, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement, the answer, the result, the attention message and the status notice, each by the rule that allows it | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow one of the Source's Threads, such as a pull request's, `own` when the Ticket opened it; a closed Thread bound again is open again. The Threads' closes, not a `ready` Report, end the Ticket |
| Sources | `threadClosed(thread, outcome, at)` | A Thread closed: each open Ticket that follows it records the close, and ends once it is done with the Threads it follows (`followsDone`): no Thread it opened is open, or, when it opened none, every Thread it follows closed. It ends `merged` or `closed` as the latest of those closes did, unless work resumed after the close has not reported `ready`, or its Executor took up, by acknowledging or answering it, a person's follow-up it decides after its latest Report other than `progress`, or the end of its last turn; a `dropped` Report then ends it as the close did |
| Sources | `recordRegret(ticketId, regret)` | Records a revert commit that named the Ticket's pull request on the Ticket's disposition (its origin Trigger's disposition), keeping the earliest revert. It is observational only: no Ticket, event and no message |
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result`, `attention`, or `status`, the source thread's notice of a ticket's current `blocked` or `failed` report when that report asks nothing |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `continueTicket(ticketId)` | Resumes a Ticket whose worker paused mid-work: after a `waiting`, `blocked`, `stalled` or `timed_out` Report, with no person's message since (`continuable`), it ends that Assignment `continued` and starts a new one in the same worktree, whose first Input is the worker's own last report. Bounded by `executor.continueBound` continues per stay (`continuesSpent`, `#394`) |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Inputs reached the Assignment's Executor Session, where each waits for a step to take it |
| Executor | `inputsRead(ticketId, inputIds)` | The Executor Session took the messages that carry these Inputs into its history (a `user/message` Session event), from which its model has them; a step that claimed them and was cancelled or failed before does not count. Each counts as read once a Report or the end of a turn follows, also after a restart, and its Ticket's end does not let go of it; an Input delivered before reads were recorded counts as read once a Report or the end of a turn followed its delivery |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records a Report and its question for a person; `dropped` ends the Ticket, and `ready` completes one that follows no Thread, and ends one done with the Threads it follows as they ended |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId, survived)` | An Assignment was running when the runtime started, and whether a turn of it verifiably survived the restart: one that did not ends as `interrupted`, its Ticket open and idle for a person's message to start it again; one that did, and one that received an Input after its latest Report, starts again with a recovery note and the Inputs delivered to it that its Executor Session did not take, as a retry does; one that had reported since keeps its Session. The DshExecutor reports each at start (`resume`), oldest Ticket first, and queues again a launch that waits |
| Executor | `closedThreadReason(ticketId, assignmentId)` | Whether startup reconciliation may end an open Ticket's running Assignment because its followed Threads are all closed: `threadMerged` or `threadClosed` once its work is finished, or undefined while a followed Thread is open or unfinished work after the close (or in a later Assignment) must still run, applying the same `unfinished` semantics as `threadClosed` |
| Executor | `assignmentReconciled(ticketId, assignmentId, reason)` | An Assignment startup reconciliation found stale, because its followed Threads closed with its work finished or its worker Session no longer exists: ends it with that explicit reason, stopping its worker and leaving the open Ticket idle; answers whether it was running and ended. The DshExecutor calls it at start (`resume`) and logs one line per reconciled Ticket |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message has arrived since. Automatic Inputs and failed launches remain held while this is true.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Acknowledged, answered and handed-back messages are excluded. For older records without acknowledgement dispositions, the outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `ticket.resumed`, `ticket.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` into notices. A human `trigger.received` delivered to Tickets becomes a follow-up relay. `pullEndNotices` sends one chat notice, using a stable id, when a Ticket ends merged or closed. Other events currently have no consumer.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and its Executor Session is named after it (`workerSessionId` in `src/executor/dsh.ts`).

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `execution`, what the Executor chose (`name`, `directory` and `assignment`); `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

An Input that carries a Trigger records whether a person wrote it, which `waitsForPerson` reads. A Thread also lists in `context` the subscribed Tickets that follow it only for context, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor acknowledged or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Outside auto mode, an inferred accept becomes a “would accept” record.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets` and `decisions`, each with `get`, `save` and list queries. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 migration converts older supported records at startup.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `launch` | DshExecutor | Launches a pending Assignment: prepare command, Executor Session, assignment message | The free worker slots, none while paused | A passing failure of the model provider or the network runs again after 5 s doubling to 300 s, three times; any other failure, and a failed prepare command, fails its Ticket. One held by a pause or by full worker slots tries again after 5 s |
| `delivery` | DshExecutor | Hands a Ticket's waiting Inputs to its running Assignment, in order | 4, none while paused | 2 s doubling to 60 s; one that waits for a worker slot tries again after 2 s |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries: a list, or a function read once at registration for a kind whose entry belongs to an optional plugin row loaded beside it, as the GitHub Source declares the ingress's `webhook` entry and reports it `absent` where that row is not loaded (`docs/018`, section 9). Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### DshExecutor

`DshExecutor` (`src/executor/dsh.ts`) provides one Session and directory per Ticket. `start` and `deliver` enqueue `launch` and `delivery` effects. `stop` cancels the turn through `Store.afterCommit`, so a rolled-back end does not stop the worker.

`prepare(ticket, outcome)` supplies the Engine's `prepareTicket` hook: short name, directory and `ticketExecution` assignment text. `workerSessionId(ticket.id)` derives the Session id.

`WorkerSlots` reserves capacity before a launch or a delivery that wakes an idle worker. A human message can use one slot beyond `maxWorkers`, and wakes have priority over launches. `activeCount` supplies panel load.

Transient provider and network failures get three retries. Launches use effect backoff; failed turns receive continuation messages after 15, 30 and 60 seconds. `inputMessage` renders each Input from current Ticket state, and `mandateInstructions` adds the matched-rule limits for inferred work.

`TurnWatcher` (`src/executor/watcher.ts`) bounds every running turn (#374) with a timer of its own, swept every fifteen seconds and never aborted by its own worker's `agent/status`: the silence bound (`executor.stallTimeoutMinutes`) ends a turn that showed nothing with no shell job or subagent holding it as `stalled`, and the budget (`executor.turnTimeoutMinutes`) ends one that ran its whole time as `timed_out`. A person's turn is exempt. The ending is one transaction through `Engine.turnStopped`: the Assignment ends with the bound as its reason and records the report saying so, and the racing completion finds it ended; `stop` then stops what the turn left, exactly as for any Assignment end. See [003 Execution](003-execution.md).

`install` subscribes to Session events; `dispose` unsubscribes. A turn end normally reports waiting, except after readiness or while human action is required. Errors report failed. At startup, `resume` reconciles stale running Assignments through `assignmentReconciled` (their followed Threads are done with the work finished, as `closedThreadReason` decides, or their worker Session no longer exists), reports unfinished closed-Thread work and other interrupted Assignments through `assignmentInterrupted`, and requeues pending launches that do not wait for a person, oldest Ticket first.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch.

`assessmentOutcome` converts the model's answer for `Engine.decide`. Evals checks inferred acceptance against the current Policy again.

`answered` is the one decision made in code rather than in the main Session: when a candidate's Trigger is a direct status question from a sender Policy's `answersStatus` admits, `src/app/answer.ts` composes the card from the Store, `Engine.answer` records it as an `answer` Decision and queues it on the Source's Channel, and the Question never reaches the Session or a Ticket. Every answer is one `Answer` value built by `answerTo` (`src/core/answers.ts`) and carried whole: the Decision's `audit.answer` keeps its text, report, receipt and `flavour`, and the reason is read from that flavour and the receipt, never composed again. `settle` then waits for the receipt and restates the same Decision with what the delivery settled as (`sent`, or `failed` with the reason the stored flavour takes for it); it composes nothing, and `src/core` reaches no composer. A chat whose last answer of the same flavour is inside its 30-second window is recorded as `throttled` instead of being sent to: the window is one per flavour, not one for the chat (`#364`), so the fallback line (`fallback`, `verb`) and the status card (`status`) and the standing line (`ticket`) each spend only their own window, and an answer of another flavour spends none of it. `#359` adds one flavour, `ticket`: `/status <ref>` from a sender Policy's `answersTicket` admits, or the one issue-style reference a direct message names, is answered with the standing of the one Ticket it resolves to — read from the Store by `src/app/ticket-status.ts`, never by a model — and the line names what it resolved to. The resolution is fixed in code and never a guess: a Ticket's id or an unambiguous prefix of one, `<repo>#<number>` by the repository short name (an unknown or ambiguous one is refused with the names that exist), a bare `#<number>` only when exactly one Ticket in the runtime has it, and a word of a title only when exactly one live Ticket matches; a reference that names several Tickets resolves to none and the chat gets the candidates. `/status` with no reference is the card, so it is this runtime's own question rather than an unknown command. `#365` adds the fifth flavour, `accepted`: when a direct message from an admitted person starts a Ticket, the accept's own transaction records one acknowledgement of it (`src/core/accepted.ts`), in the language the message was written in, naming the Ticket's id and its title and saying the result will come to that chat; the host sends it once the accept is committed, and `settle` restates it as any other answer. It is one line per Ticket, not per message: a follow-up that joins an acknowledged Ticket adds none, and its Decision says which acknowledgement the Ticket has. Where a worker's own acknowledgement of the same Ticket is queued, the chat still reads one line — the worker's reuses the runtime line's place in the Outbox — and the trail names which one went.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

Every save declares its origin: `panel`, `approval:<reason>`, `tool` or `sync`. The execution environment changes only on a `panel` save or one carrying an approval reason (which the management route requires for those fields); `executor.routing` (task routing decides which model runs, so it changes spend) and fields listed in `SETUP_FIELDS` (`src/deployment.ts`) change only on a `panel` save. Every configured task route is resolved through the live provider on save, the same check `eval.model` and `executor.model` get.

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. `current`, `version` and `history` read them; `validate`, `preview` and `save(value, baseRevision, source)` check and save them. `compose` and `skills` build Session text.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages DeepSeek Harness Sessions for both roles. `ensure` creates a Session with its role's model. `install` follows agent events and registers prompts, skills and tools for managed Sessions. Its `agent/created` listener also hands each new Session's header to the host-owned session-bindings writer (`src/app/session-bindings.ts`) when the deployment configured one; the writer never throws and never fails Session creation, so decoration does not depend on it.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify the main Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for the main Session |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Tool arguments of the main Session and the Executor Sessions into calls of the core classes, and their results into cards |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | GitHub and Feishu payloads into Triggers and Thread facts, and messages into CLI calls |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, CLI transport, the agent's process environment |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ExecutorToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.
- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Assignments | Engine |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Engine's messages and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, `worker` the DshExecutor, `scratch` the DshExecutor, which reports a scratch root that cannot take a Worker's files (#371), a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread`, `threadClosed` and `recordRegret`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Source-specific dependencies

Some generic modules still refer directly to GitHub or Feishu:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`.
- `src/app/resources.ts` reads the `feishu/` and `github/` originals; `src/app/cards.ts` uses `pullOf` for Ticket cards.
- Runtime sends `pullEndNotices` for merged or closed Tickets.
- Executor tools bind reported pull requests with `readPull` and `claimPull`, using the GitHub context exposed by Runtime.
- MasterAssessor reads repository files with `readRepositoryPath`.
- Sessions and Prompts register built-in skills only for GitHub and Feishu. Migration converts their schema-10 records.
- Setup probes GitHub and Feishu account fields, and resolves Telegram bot identity when a Telegram credential resolves. Only GitHub and Feishu receive account setup problems through `SourceContext.problem`; a failed Telegram probe is logged without the token, and a missing credential or unresolved identity is reported through Source health.


## Modules

| Path | Responsibility |
| --- | --- |
| `src/review/contracts.ts` | The orchestrator-owned review contract: the SHA-pinned `ReviewJob` and its validation, the closed engine union with its optional version, the idempotency key and job id (the version participates only when set), and the normalized `ReviewResult` with its canonical JSON. Contract only: it runs no review and calls no model, provider or GitHub |
| `src/review/evidence.ts` | What one review reads: the pull request snapshot bound to one head and base commit by reading them around the diff, the pinned head's check evidence, and the closed refusals (`self_review`, `not_independent`, `ticket_mismatch`, `pr_closed`, `unknown_head`, `head_moved`, `evidence_unavailable`, `stale`). Reads only: its GitHub surface is a closed set of read commands and paths (docs/016) |
| `src/review/heads.ts` | The host's own order on a pull request's heads: every head it first reads gets the next generation of that pull request, so a force-push, a rebase or an unrelated head is ordered by observation, never by Git history (docs/016) |
| `src/review/head.ts` | The reviewed head as files: a detached worktree at the head commit, the changed files copied out of it, and a symlink or traversal that leaves the checkout refused. Its git commands are a closed read-only set |
| `src/review/delta.ts` | The delta of a re-review: findings a new review adds and no longer reports, and those it carries over, matched on their file/line anchor, severity and problem |
| `src/review/model.ts` | Which model and provider a review runs on (#299): one precedence (`--model`, `review.model`, `REVIEW_MODEL`, the session default), a provider-qualified `provider/model` name in the job's `engine.finderModel`, the provider table naming the credential variables a review receives, and the closed reasons a model or provider that cannot run is refused with |
| `src/review/records.ts` | A persisted review, identified by its repository, pull request, base and head commits and engine fingerprint, with the backend `engine`, optional `engineVersion` and adapter `engineName`: the head and its generation, the findings in the stable severity and verdict vocabulary, the model and what was not checked, the digest over the canonical result, and the previous head and delta. Written once, read back through the same canonical form; a record whose findings no longer match its digest is not shown as a review |
| `src/review/view.ts` | The advisory reading form of a review, its engine identity, its delta, its staleness and its intactness. It names no approve, merge, comment or push: a review's only effect is the report |
| `src/review/service.ts` | The host-side review path: refusals before evidence, the head-pinned job over the host-ordered generation, the reviewed worktree handed to the engine, the single write of the review, the delta from the previous review of the same engine line, and the engine-scoped stored-review read. It asks the host for the checkout of the head it just read, and asked without a head it answers only whether one is configured |
| `src/app/review-engine.ts` | The review-engine seam and the unconfigured default, which refuses every job rather than inventing a review. Runtime composes the engine behind it from the deployment's `prAgent` block: PR-Agent when the block names a command, Guardian otherwise (docs/016) |
| `src/review/engines/pr-agent.ts` | The optional PR-Agent v0.51.0 adapter behind `ReviewEngine`: plain-diff mode, a disposable copy of the changed files, a private HOME/XDG, strict fail-closed mapping and contract validation |
| `src/review/engines/configure.ts` | The deployment's `prAgent` block as a review engine (#198): the engine identity (backend, version, finder model) reviews are keyed on, the child environment built from the explicit allowlist and operator-owned files alone (never `process.env`, never a token-like name), and the closed refusal of a block that cannot run |
| `src/review/engines/version.ts` | The startup expectation of the installed PR-Agent: `<command> --version` read once, logged as a match, a different release or an unreachable executable. A warning, never a gate |
| `src/review/invocation.ts` | The CLI-facing `review.invocation/0`, one-document `review.run/1`, and `review.receipt/1` verifier; `chain` binds the signed delegation, pinned issuer key, raw producer claim, normalized result, usage and diff paths |
| `src/review/runner.ts` | The caller-facing `runReviewInvocation()` and `resolveReviewInvocation()`: checkout facts, engine run, artifact and receipt; no filesystem writes |
| `src/review/runner-cli.ts` | The `dsh-review` CLI and built bin; thin flag parsing over `runReviewInvocation`, with `--dry-run`, the `host` and `container` engine profiles and refusal artifacts |
| `src/review/engines/container-profile.ts` | The review-engine runner image profile: the engine command and version the image owns, the provider allowlist read from the process environment, and the image's secret names whose values the receipt is given as `suppliedSecrets` |
| `src/review/delegation.ts` | The draft `review.delegation/0` signed envelope, canonical digest and Ed25519 verification reused from the G-spike |
| `src/review/diff.ts` | The strict `diff --git` path parser used where a diff is a trust boundary; `src/review/diff-paths.ts` keeps the legacy loose parser for the host's own diff |
| `src/review/diff-paths.ts` | The legacy loose `+++ b/<path>` parser the review service uses for its own diff; a trust boundary uses the strict parser instead |
| `src/index.ts` | The main plugin entry: checks the running DSH and Node against the package engine ranges, reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`, including the optional `prAgent` review block and the explicit `review.checkout` clone; `resolveDeployment` and `resolveFeishuBot` read the repository and the accounts from the Source settings, each CLI run as Executor shells run it; `reviewCheckoutOf` reads the reviewed head from `review.checkout`, with the Execution settings' directory root as the legacy fallback; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
| `src/preflight.ts` | The startup DSH and Node range preflight against `package.json` engines, the running DSH version lookup (reported as `null` when unreadable so the skipped DSH check is visible), the prototype commit, and the read-only version facts on Deployment |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/policy-rules.ts` | The rule id/name/instruction schemas the policy compiler loads without importing the runtime setup graph; `src/policy.ts` re-exports them |
| `src/policy-compile.ts` | The deterministic Markdown policy compiler (docs/022): one policy document and the current rules in, a canonical proposal (rules, clause coverage, diff, diagnostic-free) or a refusal out. Pure: writes nothing, calls no settings API, runs no model |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/navigation.ts` | Opens a DeepSeek Harness Session from the panel once the host's catalog lists it |
| `src/core/model.ts` | The domain types, among them the typed Ticket and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `followsDone`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `src/core/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `src/core/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `src/core/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `src/core/evals.ts` | `Evals`: the Evals of Threads and their Decisions |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs, and the closed-Thread reconciliation decision (`closedThreadReason`) |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/answers.ts` | `Answer`: the one value an answer to a chat carries (#361), its `AnswerFlavour` (`status`, `fallback`, `verb`, `operate`, `ticket`, `accepted`), the exhaustive table from flavour to the reason codes it takes by delivery state, and `answerTo`, which builds it |
| `src/core/accepted.ts` | `Accepted`: the acknowledgement the runtime composes when a chat's direct message starts a Ticket (#365), recorded as an `answer` Decision of flavour `accepted` inside the accept's own transaction, once per Ticket and never for a follow-up that joins one already acknowledged |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/index.ts` | The core's exports |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools, the Sources' polls and the decision log export, which never write |
| `src/app/migration.ts` | The schema 11 migration: one step from schema 10 that writes every stored record in its current shape |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/sandbox.ts` | Sandbox records for Worker execution containers: the lifecycle ledger, generation fencing and the fail-closed reconciliation decisions |
| `src/app/sandbox-docker.ts` | The rootless Docker backend: container creation, host-side attestation of the running init and its mount, the framed FIFO release, teardown and quarantine |
| `src/app/worker-sandbox.ts` | `WorkerSandboxes` (the `workerSandbox` service): U16-C configuration checks, BROKER_FS verification, startup sweep and container reconciliation, per-Assignment broker/container lifecycle, container target resolution and teardown; disabled unless `sandbox.enabled` |
| `src/sandbox-shell.ts` | DSH plugin entry `dsh-superagent/sandbox-shell` that registers the container-backed `ctx.shell` service in the Worker and Worker-subagent presets |
| `src/sandbox/config.ts` | `SandboxConfigSchema`, stateDir-derived defaults and validation of the U16-C `sandbox` plugin configuration |
| `src/sandbox/layout.ts` | Host-only layout: per-Assignment data tree under `BROKER_FS` (mirror mounted at `/run/dsh-git`, never-mounted work/control/tmp/staging, operation and quarantine directories) and short Unix socket root under `/run/user/<uid>/dsh-broker` (socket directory mounted at `/run/dsh-broker`) so socket paths stay within the AF_UNIX limit |
| `src/sandbox/bundle.ts` | Git bundle header parsing and ref validation: version/pack/object-count caps, prerequisite cap, tag-ref refusal, granted branch prefix and base-branch rules |
| `src/sandbox/environment.ts` | From-scratch sanitized environments for host Git and host `gh`/`lark-cli` children, the deployment's host GitHub CLI configuration (`HostCredentials`, `hostGhConfigDir`: the agent CLI's `~/.config/gh-agent`, never `gh`'s default `~/.config/gh`), and the pinned Git config arguments |
| `src/sandbox/protocol.ts` | Broker wire protocol (DSHB framing, streaming request reader, response frames), the protocol version 2 request envelope (caller principal, Ticket/Assignment generations, grant binding, nonce, scope), per-Assignment capability issuance/verification and the helper-header parser |
| `src/sandbox/gate.ts` | `ScopeRunner`: systemd user scope construction with explicit user-bus environment, gate handshake, cgroup/file-size/`RuntimeMaxSec` verification, `/proc` and cgroup-tree classification and the conjunctive scope-termination predicate |
| `src/sandbox/capacity.ts` | `SandboxCapacity`: disk/memory reservation accounting, per-Assignment single-operation admission and the strict admission rule over live `/proc/meminfo` and `statfs(BROKER_FS)` values |
| `src/sandbox/records.ts` | Durable operation records, JSON-lines audit log, quarantine by rename, startup sweep and crash recovery |
| `src/sandbox/git.ts` | `SandboxGit`: gated host Git (the gate, `ScopeRunner` in production, always runs the child; `execution: 'direct'` is a test-only opt-out of scopes, never of the gate), per-Assignment mirror with staging/swap, alternates-based bundle import, explicit object counting, ancestry/lease checks and the atomic `--force-with-lease` push; remote commands that cannot read the deployment's GitHub credential are refused as `host_credential_unresolved` rather than a Git result. That refusal asks the configured helper once, outside the gated Git children: in a transient `systemd-run --user --scope` of its own when the deployment runs user scopes, else in its own session/process group. Either way it is bounded: a fixed timeout, bounded output, and its containing process group or scope killed and confirmed gone before anything is reported — `/proc` state counted only for members of that group (a reaped-pending zombie counts as terminated), `systemctl show` state for a scope — so a container that outlives its grace period is reported as unresolved and logged, never as an answer. A push whose bundle names prerequisites the mirror cannot supply first refreshes the mirror inside the push operation and verifies it holds them; a bundle whose shallow boundary or parent nobody holds is still refused |
| `src/sandbox/commands.ts` | `SandboxClis`: `gh`/`lark-cli` argument allowlists and sanitized host execution with bounded output |
| `src/sandbox/broker.ts` | `SandboxBroker`: the ordered point-of-use validation of ADR section 6.2.1 (helper authentication, the derived caller principal against the claimed one, capability, current Ticket/Assignment generations, the grant with its identity, generation, revocation, expiry, principal, role, operation and scope, the replay cache and the scope derived from the payload), one-request-per-connection dispatch, and an allow/deny audit naming caller, binding and grant (see `docs/design/c3-host-plugin-trust-boundary-adr.md`) |
| `src/sandbox/grant.ts` | K-11.1 Ticket/Assignment grant: the immutable grant record and its validation, scope evaluation of a payload, the host-owned replay cache, the host grant authority store that re-reads current Ticket state, and the grant policy to record mapping |
| `src/sandbox/dispatch.ts` | K-11.4 authorization freshness and the dispatch linearization point: the single-use dispatch ticket bound to the authorization revision and the operation digest, its states and ledger, the revocation barrier that serializes a revocation commit and a ticket start, the signed monotonic watermark probe (`WatermarkFileProbe`) with its fail-closed refusals, and the `authorization_stale` / `outcome_unknown` codes (ADR section 6.2.2) |
| `src/sandbox/client.ts` | Worker-side broker client: one framed request over the Assignment's broker socket, one framed response |
| `src/sandbox/worker.ts` | Contracts between the runtime and the container shell: `WORKER_ENV_ALLOWLIST`/`allowlistedWorkerEnvironment`, `ShellTarget`, `WorkerSandboxShellHost`, `WORKER_SUBAGENT_PRESET` and `sandboxGeneration` |
| `src/sandbox/worker-shell.ts` | `ContainerBashExecutor` extending DSH's `ShellExecutor`: container `docker exec` execution with in-container PID tracking and kill, plus the host bash fallback when the sandbox is disabled |
| `src/sandbox/worker-cli.ts` | In-container Worker CLI clients for `gh`, `lark-cli` and `git`: broker requests for `gh`/`lark`, `git fetch` from the mirror, and `git push` through the broker: a mirror refresh, a bundle against the mirror tips that a shallow checkout replaces with a complete bundle (Git records a shallow clone's boundary as a prerequisite without a shallow-boundary list, which the broker must not have to supply; the sandbox workspace is cloned from the container's local mirror mount, where Git ignores `--depth`, so it sends the thin bundle), and one retry after a `bundle_invalid` refusal; built as `./sandbox-worker-cli` for the U15 image |
| `src/sandbox/workspace.ts` | #304 mode-specific workspace lifecycle: the mode (`host` when the sandbox is disabled, `sandbox` whenever it is enabled), the refusal of a workspace whose `.git` resolves outside the Assignment directory or is a worktree/bare/separate Git directory, the host-side preparation that clones the broker-refreshed Assignment mirror into the Assignment directory with the Ticket's branch checked out, and the in-container check (`git status`, the checkout root, a plain checkout, the mirror as origin) the Executor runs before its Worker starts |
| `src/sandbox/peer-helper-guard.ts` | Why a peer-identity helper that exited before publishing its socket failed: a listen or internal socket path above the 107-byte Unix limit, a signal before `bind()` with the socket directory and its filesystem named as the things to check, and the helper's own stderr when it has one |
| `scripts/acceptance/run-c2.mjs`, `scripts/acceptance/c2-cli.ts` | C-2 acceptance runner: reads `docs/acceptance/c2-acceptance.manifest.json`, runs one isolated row at a time with a scrubbed environment and per-row timeout, evaluates the predicate language over the row's JSON output, and writes immutable per-AC evidence; the CLI executes AC-46 and AC-48..AC-52 against the real broker, real Git and real systemd scopes |
| `src/app/guarded-adapter.ts` | The DSH `FileSystem` adapter over `GuardedRoot`: the v1 method surface for `read`/`write`/`edit`, an immutable Assignment identity and its branded check, and an aggregate buffered-read budget |
| `src/app/guarded-fs.ts` | The containment core of the guarded Worker filesystem: an anchored directory fd, a component-by-component `O_NOFOLLOW` walk, fd-relative reads/writes/edits, bounded resources and the DSH-shaped version token |
| `src/app/capabilities.ts` | The Worker capability checks: the paths its in-process file tools may touch, the resources it may read, the inter-agent tools it may not use, its subagent depth, and the tool guard that applies them to the Worker and every descendant |
| `src/app/capability-denials.ts` | Bounded per-Ticket Worker capability-denial counters: tool name and fixed refusal class counts, overflow past the per-Ticket tool bound, the compact aggregate record that keeps `GET state` polling to one key, and the summary the aggregate export reads |
| `src/app/routing.ts` | Task routing: the task class the host derives from a settled direction (`coding` when implementation was requested, else `other`), the route a class resolves to, the route a Ticket stores at acceptance, and the route its Executor Session is created from. The class is never taken from a model |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/packs/jcs.ts` | RFC 8785 canonical JSON: keys by UTF-16 code unit, ECMAScript numbers, no BOM or trailing newline; a lone surrogate or a cycle is refused |
| `src/packs/digest.ts` | The domain-separated identities of a pack, `content_digest` over the manifest without its own digest and signature plus the payload, and `config_digest` over the payload, each joined with one `0x00` byte |
| `src/packs/contract.ts` | The artifact contract as values: the pack schema and kind, the role allow-list, the parts no role owns, the bounds, and the closed failure codes |
| `src/packs/validate.ts` | `validatePack`: bytes, manifest, digest, `prompt_schema`, baseline and role allow-list in that order, refusing rather than repairing and never restamping a baseline |
| `src/packs/baseline.ts` | This installation's baseline facts: its plugin version and the built-in part hashes `builtInParts()` holds, for the check a pack's baseline passes or fails |
| `src/packs/admission.ts` | The `runtime/admission` composition check: the real `promptParts()` under a probe configuration, proving the part reaches only the orchestrator prompt |
| `src/packs/index.ts` | The read-only surfaces `list`, `inspect` and `verify` over a registry directory; no route, tool, lock or write (docs/017) |
| `src/packs/result.ts` | The domain-separated `result_digest` of a previewed `PromptConfig`, `SHA-256("dsh-prompt-result:v1" \|\| 0x00 \|\| JCS(result))` (docs/017) |
| `src/packs/preview.ts` | `previewPack`: the scoped preview of Slice B B1 over a `ValidatedPack` and a current config, pure and read-only, with changed, removed, overwritten and preserved parts (docs/017) |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/session-bindings/reasons.ts` | The writer's static reason vocabulary (§3.4): one code per refusal, the two reasons that are expected on a healthy host (`derivedSession`, `not_an_orchestrator`), and the outcome of one bind attempt |
| `src/session-bindings/principal.ts` | The consumer's cross-check mirrored at write time: `principal` is `<federation>/<scope>/<role>`, and a mark whose four values disagree is refused rather than written as an `AMBIGUOUS_PRINCIPAL` the reader would reject |
| `src/session-bindings/config.ts` | The validated `sessionBindings` configuration of the host-owned session-bindings writer (#331, design `docs/design/host-session-bindings-writer.md`): a strict block (`enabled`, `path`, one orchestrator mark, one dated exact override), the resolved roots, the path inside the host config root, and the consumer's `federation`/`scope`/`role`-against-`principal` cross-check, refused at load |
| `src/session-bindings/resolve.ts` | Whether one Session header is this host's orchestrator (§3): `derivedSession`, `incompleteHeader`, `not_an_orchestrator`, `outsideScopeRoot` by path component, and the identity; no fallback to `lead` and no guess |
| `src/session-bindings/file.ts` | The file contract (§4): an `O_NOFOLLOW` walk from the host config root, regular file, `0600`, `0700` parent, this uid, no symlink and no repair, the existing document preserved and only ever appended to, and an atomic temp + `fsync` + `rename` + directory `fsync` that leaves no temporary on failure |
| `src/session-bindings/node-fs.ts` | The production `node:fs` calls behind the file contract's seam, and the test doubles that fail one write or one `rename` |
| `src/session-bindings/operator.ts` | The `session-bindings check` operator command (design §8.1 row 4, owner decision): validates the configuration with the writer's loader and reports what a (simulated) bind would do through the writer's own validation path. It never writes |
| `src/session-bindings/index.ts` | The writer: `createSessionBindingsWriter` (bind and dry run, never throwing), the boot line, and the re-exports of the pieces above. Host code only: no tool, no route, no key, token, network or child process, and no delete path |
| `src/cli/session-bindings.ts` | The `session-bindings` bin: a thin process shell over `runOperator` |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions, including the positive `probe` existence result used by the optional diagnostics host Session probe |
| `src/app/session-bindings.ts` | The `agent/created` adapter of the host-owned session-bindings writer (#331): reads the Session header, hands it to the writer from `Sessions.install()`'s existing listener, and logs one line per attempt — a static outcome, the Session id and, for a refusal, one static reason code |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema, the window `orchestrator_eval` answers, and the chat answer a status question gets before its card (`answered`, `settle`) |
| `src/app/answer.ts` | A direct status question in a chat (#346): recognising it in code, the card composed from the Store, the undelivered line, and the answering window |
| `src/app/ticket-status.ts` | One named Ticket's standing in a chat (#359): reading `/status <ref>` or the one reference a message names, resolving it in the fixed order that never guesses, and composing the line that names what it resolved to |
| `src/app/commands-chat.ts` | Operator commands in a chat (#350): the verbs and their syntax, the Ticket a target names, the reply each carries out, and the reasons it records |
| `src/app/operator-path.ts` | The operator a chat command acts as (#350): the routes it reaches, the scope each needs, and the audit record a route's guard writes, written once before the reply goes out |
| `src/app/operator-credential.ts` | The operator credential the instance holds (#387): its state and expiry for `health` — `ready` until the moment it stops being usable, `error` once it is past — and the bounded re-adoption of the deployment's bootstrap credential from `bootstrap.credentialFile` once the held one has expired, never while it is valid |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | The main Session's tools |
| `src/app/tools/executor.ts` | An Executor Session's tools |
| `src/app/http.ts` | The `/orchestrator/api` routes: same-origin and loopback checks, then the principal gate (service or named operator, classified from the credential) and the scope each route declares (`accessTable`, also exported as `managementRouteAccess` for the per-route tests) before dispatch, one generic 401 for every refused credential, one attributable audit record per mutation with the concrete target and its before/after digests, the operator credential lifecycle routes (issue, list, rotate and revoke by credential id, never by secret), request limits, one status per kind of failure, the streamed JSON Lines decision log export, the per-rule aggregate export with capability-denial counters, the read-only per-instance capacity route (`docs/023`), the Peer-authenticated `/orchestrator/capability` bootstrap route, and optional host-mounted diagnostics binding plus `managementRouteKeys` for route-table tests |
| `src/app/diagnostics/types.ts` | Closed S1 diagnostics schema: five query IDs, closed finding/truncation codes, fixed budgets/mode fields, result contract and closed parameter/health-code lists |
| `src/app/diagnostics/params.ts` | Strict parameter schemas for the five closed diagnostics queries; rejects unknown, malformed, oversized and out-of-window parameters |
| `src/app/diagnostics/budget.ts` | Shared logical row/byte budget (`RowBudget`) for one diagnostics request; source-value byte accounting, not physical I/O |
| `src/app/diagnostics/privacy.ts` | Opaque identifier hashing, safe internal-ID references, built-in tool-name allowlist and fixed evidence source names |
| `src/app/diagnostics/sql-catalog.ts` | Fixed reviewed SELECT/WITH SQL steps, parameter metadata and ordered query step lists; internal mode-probe steps |
| `src/app/diagnostics/executor.ts` | `DiagnosticSqlExecutor` contract, execution limits/results/caps, `ModeUnavailableError`, `SourceReadError` and truncation mapping |
| `src/app/diagnostics/queries.ts` | Field-by-field projections for the five closed queries into allowlisted, privacy-safe findings, sources and summaries |
| `src/app/diagnostics/service.ts` | One diagnostics request: strict parameters, shared budget, optional health snapshot and host Session probe, ordering, pagination, response byte cap and partial/complete status |
| `src/app/diagnostics/verifier.ts` | Consumer-side #35 M2 credential verifier contract and `DiagnosticsOperatorCredentialVerifier`, the adapter over #35 M2's operator credentials that admits exactly a `diagnostics:read` credential and never stores, issues, rotates or revokes one |
| `src/app/diagnostics/gate.ts` | Fail-closed diagnostics gate: default disabled, startup verification and per-request rechecks of registry, dependencies, routes, tools, profile, mode, reader, isolation and cutover evidence |
| `src/app/diagnostics/handler.ts` | GET-only host diagnostics handler, same-origin defense, gate/verifier consumption, the #35 M2 operator claim `claimRequired()` requires unless a host opts out with exactly `false`, generic errors, `no-store` private sink and the disabled-by-default HTTP binding |
| `src/app/diagnostics/cutover.ts` | Operator cutover evidence, read-only baseline inventory/digests, conservative record classification and invalidation rules; never emits post-cutover/mitigated-by-m1 |
| `src/app/diagnostics/harness.ts` | S1-owned I4 adversarial M1 probe catalogue/classification and host-held evidence writer/reader outside Worker reach |
| `src/app/diagnostics/mode-a.ts` | Mode A (`instrumented-binding`) executor: verifies the host-built addon digest and runs fixed SQL on a dedicated Node worker thread with a dead-man termination |
| `src/app/diagnostics/mode-b.ts` | Mode B (`subprocess-os-limits`) executor: per-request cgroup v2 limits, `RLIMIT_CPU`, namespaces/read-only WAL mount, helper protocol, termination/reaping/cleanup and fail-closed mode verification |
| `src/app/token.ts` | `ManagementToken`: the `<stateDir>/management-token` service secret, atomic `0600` creation at plugin init, cached per-request reads, constant-time verification of the prefixed service credential, state-directory permission validation and fail-closed handling of malformed or insecure token state; the read and mutation scope lists and the bounded operator lifetimes; `ManagementPrincipals`: in-memory named operator credentials issued under an id with an explicit scope set and a bounded TTL, rotated and revoked without a restart, each kept as a public `CredentialStatus` after it ends, verified in constant time and keyed for `CredentialDigests` |
| `src/app/audit.ts` | `ManagementAudit`: the attributable trail of management actions (actor, scope, target, previous/new digest, result) kept in memory and appended as JSON Lines under the state directory, every record carrying its `prevHash`/`hash` so one SHA-256 chain spans restarts, a chain over a pre-existing unchained trail declared in `management-audit.chain-start.json` and read back as a legacy prefix, and an instance that refuses to append to a trail whose chain does not continue, with `recordDurably` refusing an action whose record is not written **and synchronized**; `OperatorLifecycle`: issue, list, rotate and revoke by credential id within the caller's delegation ceiling, each an `intent` record before the change and an `applied` or `refused` record after it, and a partial effect recorded as `appliedWithErrors` |
| `src/app/change.ts` | The canonical change descriptor and its SHA-256 digest (`docs/design/agent-config-mutation-approval.md` §4): `describeSettingsChange` and `describePromptsChange` parse a proposed value with exactly the schemas its save uses, over `canonicalJson`/`canonicalDigest`, so an approval covers one exact change and an invalid value is refused before anything is claimed |
| `src/app/requests.ts` | The delivered-request ledger: which candidate card reached the main Session for each Trigger (`KV.requests.delivered`), written where the card is handed over and read by the guard, so a save can only cite a request this Session received |
| `src/app/turn-input.ts` | `TurnProjection`: the messages each Session's open turn took, from `turn/start`, `turn/end`, `user/message` and `agent/inbox/claimed`, replayed on load, so a request from an earlier turn is `stale-request` |
| `src/app/consumption.ts` | `ConsumptionLedger`: the durable `pending`/`confirmed` entry each Trigger's one configuration change makes (`KV.consumption.entry`), claimed once by one compare-and-set, confirmed after the save, released only for a known pre-commit refusal, and left `pending` by an ambiguous failure |
| `src/app/mutation-guard.ts` | The configuration and policy mutation guard (K-5, `docs/015`): `MUTATION_INVENTORY` enumerates every mutation path with the scopes it requires, `WRITE` in `http.ts` takes each route's authority from it, `needsApproval` and `settingsChanges` decide and describe the changes that need a recorded reason, and `ConfigurationGuard` admits a main-Session save only in the main Session, only with the Trigger of a person's explicit request, and only with a current, unspent request claimed once for the exact change, revalidating the block revision and digest at commit, asking the host's approval port — absent by default, so a tool-origin save fails closed — and recording the actor, the target, the change digest, the approval outcome and the authorization |
| `src/app/audit-chain.ts` | The tamper-evident half of the management audit (C-3d.1): `recordHash`/`chainLink` over a record's RFC 8785 canonical bytes, `verifyChain` over a parsed trail (genesis, a declared legacy prefix, and a named break for a changed, reordered, duplicated or unchained record), operator-signed Ed25519 `Checkpoint` parsing and `verifyCheckpoints` (signature, `revision` order and `previousCheckpoint` continuity), `signNextCheckpoint` building and signing the next checkpoint of a trail after checking both, and the offline read-only verifier the CLI `scripts/audit-verify.ts` exposes as `verifyAudit` |
| `src/app/attribution.ts` | What a management mutation changed: `mutationSnapshot` projects a route's concrete target and the state it can alter from the Store, `attributed` turns the projections before and after into digests, and `NOT_DIGESTED` states the routes with no state to digest |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page (including its bounded capability-denial counter), the Mandate basis facts and the Executor's load |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search, the Decision list and its JSON Lines export |
| `src/app/views/regret.ts` | A Ticket's regret fact on its disposition and the per-admission-rule aggregation export with disposition-independent capability-denial counters |
| `src/app/views/capacity.ts` | The read-only per-instance capacity payload of `GET capacity` (`docs/023`, section 2): the instance id and mode/target, service state and port, the executor load with `available` clamped at zero, `paused`, the setup problem as `place` and `code`, the summarized health entries and the always-`unknown` budget, assembled only from what this instance observes, with no host metric, token, prompt or host path |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/executor/dsh.ts` | The DshExecutor, `WorkerSlots`, `ticketExecution`, `inputMessage` and `mandateInstructions` |
| `src/executor/base.ts` | The stale-base guard (#311, #317, #339): `baseCloneFor`, which resolves the clone of a Ticket's own repository from `executor.baseClone` or `executor.baseCloneTemplate` (never another repository's clone), `baseIsBehind`, the pure verdict on where a base clone's `HEAD` is relative to `refs/remotes/origin/<branch>` — `current` only when it is that commit, `behind` when it is an ancestor of it, `notReference` when it is neither, with `checkBaseClone` also refusing a clone at that commit that is checked out on another branch — `checkBaseClone`, its Git reading (proven against a real repository by `tests/executor-base-wiring.spec.ts`), `staleBaseGuardNotice`, the one startup line naming covered and uncovered repositories (what the template covers when the Source names no repository, #326), and `StaleBaseError` with the reasons `workspace_base_stale`, `base_not_reference`, `base_clone_unusable` and `base_unrepairable` (a base clone whose own config could not be read or repaired before preparation, #390) and the refresh or reset that clears them, plus `changedPaths`, the one summary of a dirty clone's tracked paths that the launch refusal and `scripts/ops/refresh-base-clones.sh` both print (#406) |
| `src/executor/watcher.ts` | The bound on a turn (#374): `TurnWatcher` with its own timer, `turnBegan` and `turnActivity`, the stored facts it reads, and `TurnBound`, `stalled` or `timed_out` |
| `src/executor/background.ts` | A worker's background work in DeepSeek Harness, the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`, whose minimal `SubagentService` is picked from DSH's `SubagentRuntime` so API drift fails typecheck): `runningJobs`, `untilQuiet`, `killJobs`, `collectJobs`, `stopSubagents` (which stops the worker's whole subagent tree without closing its admission), `stopBackground`, `until`, and `cancelled`, the workers whose turn a stop of their subagents cancelled |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the configured repository and validated; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's process environment: command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory. It also writes, per capability set, a `gh` shim and a git configuration whose helper is that shim, plus the routed `gh` that resolves a call's Ticket directory from the store |
| `src/infra/routing-script.ts` | The shell a set's `gh` shim runs: `ghRoutingScript` decides a command group by `--repo`/`-R`, `api` by its endpoint after every value flag's value, and `auth git-credential` by the `path=` of the request git sends on stdin, refusing anything outside the set before it prints a credential |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/infra/scratch.ts` | Where a Worker's disposable files live (#371): the deployment's scratch root and the two directories under it, one run directory named after its owner, the startup sweep that removes what a crash left once it is older than the bound, and the full-or-unwritable errors a launch reports instead of dying of `ENOSPC` |
| `src/infra/log-sink.ts` | #319: the plugin's one process-log exporter. DSH's `ctx.logger` fans out to its memory buffer and no console sink, so a plugin's records reached no log; this sink writes each `dsh-superagent` record to stdout as one level-prefixed line, proves itself at startup with `LOG_SINK_SELFTEST`, and reports `LOG_SINK_UNPROVEN` instead of failing silent |
| `src/sources/kind.ts` | The `SourceKind` protocol |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub and Feishu polling share: `POLL_HORIZON_MS`, `pollTier`, `polled`, `pollDue`, `cursorAt`, `POLL_CONCURRENCY`, `bounded`, and `pollThreads`, which paces live, active and dormant Threads, bounds concurrent reads, and keeps a failure on its Thread as `pollError` |
| `src/sources/github.ts` | The GitHub kind and plugin entry, exported as `./github-watch`: a poll round of notifications, the pull requests of open Tickets with their CI, revert commits on default branches (the first scan of a repository looks back 24 hours, then resumes from its stored cursor), and subscribed Threads |
| `src/sources/github-trigger.ts` | GitHub comments, reviews, Issue bodies and CI changes as Triggers, and GitHub addresses |
| `src/sources/github-pull.ts` | The pull request rules: which pull requests a Ticket follows (`claimPull`, `observePull`), the closes it reports to the Engine, and `pullEndNotices`, the chat notice of a Ticket that ended merged or closed |
| `src/sources/github-regret.ts` | Revert commit parsing: the pull request references a revert message makes (`revertReferences`) and the regret fact for one Ticket (`regretFact`) |
| `src/sources/github-channel.ts` | The GitHub Channel: comments and review thread replies, `sent` or `gone` |
| `src/sources/github-webhook.ts` | The wake-only webhook ingress core: HMAC admission, the atomic `in_flight → wake → done` delivery claim, the wake hint and its families, the 24-hour retention and the 4096-record cap (docs/018) |
| `src/sources/github-wake.ts` | What a webhook wake leaves behind (#369): the retry rounds a wake that found nothing runs within the first minute, whether a round found anything, and the bounded trail of empty wakes the `github` entry reports (docs/018 §6) |
| `src/sources/github-webhook-ingress.ts` | The optional `github-webhook` plugin entry, exported as `./github-webhook`: the settings form and its rotation rule, the loopback `http.Server`, and the Webhook health entry |
| `src/sources/github-read.ts` | CI snapshots, repository reads, the `github/` resources, and `githubThreadContext`: an Issue's or pull request's conversation by page |
| `src/sources/feishu.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu-loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/sources/feishu-channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/sources/telegram.ts` | The Telegram kind and plugin entry, exported as `./telegram-watch`, with its Policy part and settings form |
| `src/sources/telegram-config.ts` | Telegram Source configuration schema, shared bot identity type and id rules |
| `src/sources/telegram-api.ts` | Minimal Telegram Bot API client: getMe/getUpdates/sendMessage/getChat, error classification and token redaction |
| `src/sources/telegram-trigger.ts` | Telegram messages as Triggers, mention/reply/topic Thread resolution and string id Channel addresses |
| `src/sources/telegram-channel.ts` | The Telegram Channel: conservative UTF-16 text splitting, Bot API sends, sent-message Thread capture and `sent`/`gone` classification |
| `src/sources/telegram-loops.ts` | The Telegram poller: getUpdates offset rules, update ingestion, credential resolution, health and bounded message-thread retention |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts; this tab's operator credential, held in memory and proven by the `GET state` that presents it; and the mutation gate: a tab holding no credential, or one the host has not admitted with a mutation scope, gates every mutation control, a mutation answered `operatorRequired` raises the gate, and only an admitted credential lowers it, while reads continue |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`: the capability token is fetched from the bootstrap route, kept in memory, and presented as the service credential (`management-token-<token>`) by a tab holding no operator credential, with a one-time refresh after a 401; a tab holding one presents it with `x-orchestrator-principal: operator`, asks its operator for the reason an `approvalRequired` save needs and resends that save with it; the machine-readable `code` of a refusal the panel acts on; and the Decision filters of the Eval status |
| `src/client/operator.tsx` | The operator's side of the panel: the line above every page that says which credential this tab is and what it may change, the field an operator pastes a credential into, the write scopes spelled out, and the dialog that asks for the reason a widening save needs (#342) |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, Inputs and Assignments |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text |
| `tests/fixtures/visual/` | The visual capture's fixture page (real `App`/`SourceSettings` over a checked-in fake management API, English, light, 1440×900), its light-theme token stand-in, its minimal DevTools-protocol browser driver, and the harness `scripts/visual/capture.mjs` drives; no DSH host, token or browser package is involved (see the [visual capture runbook](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/runbooks/visual-capture.md)) |
| `src/federation/announcement.ts` | A federation discovery announcement: its strict schema, RFC 8785 signed bytes, freshness-independent content digest and Ed25519 signature check |
| `src/federation/verify.ts` | A-side discovery verification: one out-of-band trust anchor, scope and freshness checks, last-seen generation/rollback/conflict state, and a `suggested, not authorized` receipt |
| `src/federation/dupjson.ts` | Duplicate-aware reading of raw trust JSON: every object member name is decoded and a name repeated in any object at any depth is refused before `JSON.parse` keeps one of the values |
| `src/federation/state.ts` | The strict `trust.state.json` lifecycle store: pin version, last accepted content, bounded seen statements, rebootstrap mark, bindings and revisions; missing or unreadable state fails closed |
| `src/federation/lifecycle.ts` | The lifecycle decision order over announcements and the accepted state: duplicate/schema/identity/signer/signature/time/scope checks, heartbeat, content update and key-rotation transitions with epoch and binding checks |
| `src/federation/witness.ts` | The rebootstrap witness artifact and verification order: duplicate-aware parse, prior-pin and pin digest, two distinct witnesses, policy window, signatures over the domain-tagged bytes, revocations and chain checks |
| `src/federation/store.ts` | The operator-side files of the verifier CLI (#181): the instance's `trust.pin.json`, `trust.state.json` and `trust.state.digest`, read through the ordinary pin and state readers, an exclusive `trust.lock` per transaction, and an all-or-nothing write that re-checks every file and stages each replacement before renaming it into place |
| `src/federation/watch.ts` | The watch derivation (#181): freshness (`current`/`lagging`/`stale`/`unknown`) and trust status (`active`, `rotation_*`, `revoked`, `expired`, `state_missing`) as separate dimensions, the alert kinds of 018 section 6 with their `notBefore`, and one `federation-watch.jsonl` record per evaluation; a reader that suggests, authorizes and acts on nothing |
| `src/federation/trust.ts` | The read-only trust documents of the v1 lifecycle: the strict `federation-pin` with its chain and history checks (`pin_stale`, `pin_rollback`, `pin_invalid`, `pin_history_unavailable`), the strict `trust-update` and `trust-transition` proposals, and `verifyProposal`, which returns receipts and the effect of an acceptance without mutating the pin, its documents or any state; transition authority belongs to the key that owns the accepted epoch, so a `trust-transition` is reviewed only against the accept record (#186) |
| `src/pap/types.ts` | The adapter's own types, never the verifier's: the window, the Policy and audit claims, the producer identity, the closed refusal vocabulary, the per-check receipt and the result union of a receipt or a refusal |
| `src/pap/format.ts` | The PAP v0.1 primitives this producer needs, reimplemented from the RFC rather than imported: RFC 8785 canonical JSON over the I-JSON subset, the domain-separated `H(domain, octets)` digests, the length-prefixed input framing, LF normalization and the duplicate-member refusal; no federation package is a dependency (020) |
| `src/pap/package.ts` | The decision-window producer: the window, Policy and checkpoint validation that refuses a window that cannot be evidence, the packed evidence document and the PAP metadata, and the canonical manifest whose `packageIdentity` is the package's identity |
| `src/pap/package-writer.ts` | Writes a built package as the directory tree of RFC 4.2, deciding nothing |
| `src/pap/verifier.ts` | The pinned external `pap` CLI as a subprocess: `PAP_VERIFIER` resolution (executable, `dist/node-entry.js` or package directory), the verifier's `--version` identity, the artifact's SHA-256, the pin comparison, a credential-scrubbed environment, and a run that reads one report and refuses exit 64/70/74 |
| `src/pap/receipt.ts` | The independent-verifier receipt: one entry per declared check, the package identity, the verifier identity and the decision-window digest, the coverage and dimensions, and the statement that a PASS is never a trust or authorization verdict; its writer |
| `src/pap/receipt-key.ts` | The receipt authenticity boundary: a host-local Ed25519 key beside the receipts, the detached signature over the canonical receipt body, and verification against the public key the receipt carries |
| `src/pap/window.ts` | What a window is read from: the export lines and their bounds, the Policy claim over the settings blocks `policyVersion` covers, and the newest operator checkpoint through the audit chain's own parser |
| `src/pap/index.ts` | `verifyWindow` and `verifyPackage`: resolve and pin the verifier, pack, write, run and receipt in that fixed order, with a refusal instead of a receipt at every failure |
| `scripts/pap-decision-window.ts` | The CLI of the PAP adapter: the export through the management credential, the settings snapshot from the store, the operator's checkpoint file and the running release manifest in, one receipt or one refusal out (020) |
| `scripts/pap-decision-window-support.ts` | The CLI's host surface: the export read through the consumer's token, media-type and record validation, the settings snapshot through a read-only SQLite connection, and the profile's port |
| `scripts/review/run.ts` | The source-level entry point to `src/review/runner-cli.ts`; the built bin is `lib/review-runner.js` |
| `src/remote-execution/backend.ts` | The one-shot `RemoteExecutionBackend` boundary of the worker-runtime ADR: a bounded request in, raw response, stderr and exit status out; no session, credentials or acceptance decision |
| `src/fer-poc/contracts.ts` | The DSH-owned Stage A contracts: `PocTicket` and the `fer.mvp/0` request, response, receipt and decision shapes, reimplemented from the wire without a FER import |
| `src/fer-poc/request.ts` | The fixed Stage A request: exact UTF-8 bytes, one terminating LF, and the SHA-256 over the bytes excluding it; no JSON canonicalization |
| `src/fer-poc/fer-cli-runner.ts` | The shared FER subprocess transport: exact request bytes on stdin, bounded stdout/stderr capture, process-group kill on the deadline, no parsing and no judgement |
| `src/fer-poc/fer-backend.ts` | Starts the FER M2A CLI with a from-scratch environment, writes the exact request bytes and captures stdout, stderr and the exit code |
| `src/fer-poc/live-backend.ts` | The live M2b variant: starts the FER M2b CLI with a from-scratch environment and trusted live configuration (slug, template or image, key file path, spend cap), writes the exact request bytes and captures the raw observation |
| `src/fer-poc/evidence.ts` | The raw Stage A bundle: request, response, artifacts and lifecycle bytes with a digest manifest; loading rejects a path that escapes the bundle |
| `src/fer-poc/strict-json.ts` | Duplicate-aware JSON parsing for untrusted evidence: rejects duplicate object member names at any depth, so no member is silently last-wins between a check and the bytes it reads |
| `src/fer-poc/validator.ts` | The DSH-owned Stage A validator: request/ticket/response bindings, input and artifact digests, egress consistency, workload and teardown consistency, and the ACCEPT/REJECT/INCOMPLETE rule that never reads the FER report verdict |
| `src/fer-poc/decision.ts` | The recorded Stage A decision: verdict, checks, validator Session, measured evidence digests and the FER report verdict kept as evidence only |
| `src/fer-poc/contexts.ts` | The two DSH tool contexts of Stage A: the initiator may only submit, the validator may only validate and record, each in its own workspace and scope |
| `src/ci/action-pins.ts` | The workflow action-pin policy of the release-CI guard (#199): the text scan that finds every `uses:` step with its job, name and line, the pin rules (a full lowercase SHA, a commit of the repository the pin names, a recorded release still on its tag, no retracted version, fail-closed when unreadable), the `runs: unresolvable` rule for a workflow whose latest run failed, and the strict pin-file schema that refuses to switch commit verification off |
| `src/ci/docker-context.ts` | The static half of the Worker-image smoke (#200): the `file:` dependencies a lockfile names, the context `COPY` instructions of `scripts/broker/Dockerfile` (continuations joined, `--from` stage copies skipped), and the rule that refuses a dependency no `COPY` source covers; the Dockerfile is read fail-closed, so a `COPY` the reader cannot parse is an error rather than a skipped path |
| `src/ci/reviewer-image.ts` | The review-engine image's release identity and digest allowlist (#257): the checked-in allowlist reader (kind, image repository, the workflow's keyless identity at `refs/heads/main`, the GitHub OIDC issuer; a duplicate id or digest, a tag, a malformed digest or an unknown status refuses the file), the reference parser that refuses every tag — `latest` above all — and every non-`sha256` digest, the active/unlisted/retired decision, the exact `cosign verify` and `cosign verify-attestation` arguments, and the entry a release run offers for a reviewed pull request |
| `src/ci/workflow-yaml.ts` | The small YAML reader the workflow tests need (#258): block mappings and sequences, a sequence at its key's own column and an item's entries at the dash line's or the item's own column, literal and folded blocks, one-line flow sequences and mappings, quoted and plain scalars — and a refusal, with its line number, for anchors, aliases, tags, document markers, tab indentation or a flow collection left open, so a workflow the tests cannot read fails them rather than being asserted against a wrong document |
| `src/release/manifest.ts` | The runtime release manifest of [006 Deployment](006-deployment.md)'s release pipeline (#152 Slice 1, #166): its strict schema, the SemVer/prerelease and version-range policy, the canonical signed bytes (RFC 8785 without `publisher.identity`), the duplicate-member refusal and the canonical asset text; it reads no network and pulls no image |
| `src/release/announcement.ts` | The runtime-evolution announcement of design record 024 (#269): the strict `agent-federation/runtime-announcement/v1` schema with the release-workflow or participant-key signer union, the release/requires/protocol declarations, the claims and evidence, the RFC 8785 canonical bytes, the domain-separated `announcement_id` that the signed bytes carry but the id itself does not cover, the duplicate-member refusal and the closed refusal vocabulary; it parses and canonicalizes a document and fetches, signs, records and adopts nothing |
| `src/release/announcement-discovery.ts` | Discovery of the release-adjacent announcement pair (#270, design record 024 §4): the release resolved from a repository and tag or a release URL, the well-known `dsh-runtime-announcement.json` and `dsh-runtime-announcement.sigstore.json` named under that release's assets directory beside its `dsh-runtime-release.json`, one credential-free request per asset under one deadline and a body cap, the closed refusals (invalid release, missing asset, mismatched pair, refused asset URL, non-2xx, timeout, network failure, oversized asset, malformed document), and a bounded cache of raw bytes that is read through the #269 schema on every call; it verifies no signature or digest, writes no record and adopts nothing |
| `src/release/announcement-policy.ts` | The receiver's verification policy for a runtime-evolution announcement (024, #271): the release-workflow certificate or the pinned participant key, the announcement bundle over its signed bytes, the manifest and image digest bindings and the manifest's own `requires` projection, compatibility against the **manifest's** ranges, and replay/downgrade/scope conflicts against the retained verified record and the adopted-release record; it decides and names every refusal, and writes, adopts and fetches nothing |
| `src/release/announcement-receipt.ts` | The receiver's receipt and its records (024 §5.1/§5.6): the split `verified`/`claims` receipt with its stated local-store limitation, write-once de-duplication by `(announcement_id, publisher, signer, key_id)`, the retained verified-announcement record, the adopted-release record read and never written, and a store whose files are read back through strict schemas |
| `src/release/announcement-state.ts` | Revocation, equivocation and conflict records for runtime announcements (#272, design record 024 §5.3-5.5): the signed `agent-federation/runtime-announcement-revocation/v1` document with its typed reason, duplicate-member refusal, domain-separated `revocation_id` and pinned signer; the reading of one revocation set from the publisher's release, the revoked release's own assets, a federation surface, a mirror or an operator file, grouped by recomputed id so one withdrawal carries every source and two withdrawals of one target stay two; the stored revocation record with its per-source sightings, matched announcement and the local alert a revoked adopted release raises; the stored conflict record with both sides, their first and last sightings and sources; the equivocation assessment that records both sides and refuses both without ever preferring the newest timestamp; the closed refusal and conflict vocabularies; and a store that fails closed rather than reading as one without a revocation |
| `scripts/verify-announcement.ts` | Read-only announcement verifier: the announcement, the evidence the operator's own tools observed, the pinned anchor and the receiver's facts in, one split receipt in the store and a report out; exit 0 verified, 1 refused, 2 bad input; it pulls no image, restarts no runtime, writes no adopted-release record or pin, and changes nothing outside its store (see [006 Deployment](006-deployment.md)) |
| `scripts/verify-release.ts` | Read-only remote admission verifier: one manifest, one evidence file and one pinned trust anchor in, one receipt out; it checks signature identity/issuer, the signed bytes, image signature, attestation and SBOM subjects, compatibility and the release sequence, and pulls, writes and mutates nothing (see [006 Deployment](006-deployment.md)) |
| `src/release/policy.ts` | The admission policy the verifier applies: the exact tag-ref certificate identity, the pinned workflow and repository, the compatibility and sequence rules, and the closed refusal vocabulary; every check is fail-closed |
| `scripts/verify-docker-context.ts` | Runs the context check of #200 and names every uncovered `file:` path with its lockfile line: the CI lane runs it before the install, and the `docker-smoke` workflow before it builds the Worker image |
| `scripts/release-manifest.ts` | Writes the `dsh-runtime-release.json` asset of one run from the facts the release workflow observed (digest, identity, base-image digest, lockfile digest), refusing to write a document the verifier would not read |
`src/sources/github.ts`, `src/sources/feishu.ts` and `src/sources/telegram.ts` are also the entries of the three Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch`, `./feishu-watch` and `./telegram-watch`; `src/sources/github-webhook-ingress.ts` is the entry of the optional webhook ingress plugin exported as `./github-webhook`; `src/sandbox-shell.ts` is the entry of the container-backed Worker shell plugin exported as `./sandbox-shell`. The bundle's `cordis.patch.yml` inserts the plugins, with the webhook ingress, Feishu and Telegram disabled, and defines the Worker, Worker-subagent and router presets.

## Tests

| Test | Covers |
| --- | --- |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/configuration-guard.spec.ts` | The configuration and policy mutation guard: the inventory against the route table, the guarded tools and the attribution; the service principal and partial operators refused; the approval reason for widening saves and its absence for narrowing ones; the main-Session identity, the explicit-request Trigger and the applied record with its digests and authorization |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/policy-compile.spec.ts` | The Markdown policy compiler (docs/022): a valid document into `RuleSchema` rules, every refusal with its code and line, clause coverage, digest stability, determinism, the diff, and the compiler's purity |
| `tests/policy-compile-cli.spec.ts` | The policy compiler's CLI (docs/022): exit statuses, an untouched output on a refusal, `--current` and `--disable`, and a run with every outgoing connection refused |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/github-webhook.spec.ts` | The wake-only GitHub webhook ingress (docs/018): admission refusals that write no record, the `in_flight → wake → done` order and every crash window, the wake hint, retention and the cap, secret rotation, the two switches, the loopback listener and its bind failure, and the boundary that no handler path builds a Trigger or reads GitHub
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, revert-commit regret facts, health |
| `tests/telegram.spec.ts` | The Telegram Source: trigger/thread mapping, scope and Policy, credential seam, Channel sends/splitting, offset and malformed-update rules, thread-map retention, polling health and plugin registration |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, and repository-scoped GitHub calls |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, and when it lets go |
| `tests/answer.spec.ts` | A direct status question in a Telegram chat: the card delivered through the Source with its receipt, a work request still a Ticket, an unlisted sender, the answering window, and a gone chat (#346) |
| `tests/ticket-status.spec.ts` | A named Ticket's standing in a chat (#359): the four resolution orders and their refusals, the candidates an ambiguous reference answers with, the standing line verbatim, a bare `/status` still the card, and no state created (#359) |
| `tests/operator-commands.spec.ts` | Operator commands in a Telegram chat (#350): pause, resume, stop by id or title word, `/stop all`, retry, an ambiguous or missing target, a group, an unlisted sender, no operator credential, two commands in a row, and a command that never becomes a Ticket |
| `tests/accepted.spec.ts` | The runtime acknowledges a chat's work itself (#365): the acknowledgement verbatim in each language, the line recorded in the accept's transaction with the Ticket's id and title, once per Ticket with a follow-up adding none, and no line for a stranger, a bot, a status question or a fallback message |
| `tests/scratch.spec.ts` | Scratch has a root the deployment names (#371): the default `<stateDir>/scratch`, a Worker launch's and prepare command's directories under it and not `/tmp`, removed when the session ends or its start throws, the startup sweep that keeps a run in flight, and a scratch root that cannot be written as the `scratch` health entry `/status` shows |
| `tests/no-silence.spec.ts` | A direct message from a listed person never ends in silence (#354): both fallback sentences verbatim, a plan, a question with a subject, an unknown slash command, a command of another bot, the answering window of each flavour and the flavours not sharing one (#364), a stranger and a bot left unanswered, a status question still the card and a work request still a Ticket |
| `tests/background.spec.ts` | Waiting for a worker's shell jobs and subagents: an end that woke it, a host that stops, and stopping the whole tree without closing the worker's admission |
| `tests/turn-watcher.spec.ts` | The bound on a turn (#374): the two bounds asking different questions with the silence one first, background work and a person's turn never bounded, the watcher's own timer and its one ending, and the runtime recording `stalled` for a hung wrapper with the slot released, the report relayed and the Ticket open |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/sandbox.spec.ts` | Sandbox lifecycle records: legal transitions, generation fencing and reconciliation decisions |
| `tests/sandbox-docker.spec.ts` | The Docker backend's pure checks: attestation matrix, mountinfo parsing, probe report and release line |
| `tests/sandbox-layout.spec.ts` | BROKER_FS layout paths, mount separation and path-segment validation |
| `tests/sandbox-bundle.spec.ts` | Git bundle header parsing (real bundles, thin prerequisites, tags), grant rules, object/ref/prerequisite caps and malformed inputs |
| `tests/sandbox-environment.spec.ts` | Sanitized host Git and CLI environments; the host Git child reads the deployment's CLI config through `GH_CONFIG_DIR`, never its temp `HOME`; hostile parent variables do not reach real Git |
| `tests/sandbox-protocol.spec.ts` | Capability tokens, request/response framing, streaming payloads, malformed frames and limits, and the protocol version 2 envelope with its refusals |
| `tests/sandbox-grant.spec.ts` | K-11.1 grants: record validation, point-of-use binding refusals, scope evaluation and the host grant authority |
| `tests/sandbox-dispatch.spec.ts` | K-11.4 dispatch tickets and freshness: single use and replay, decision/revocation/start ordering in both directions, the unknown outcome of an unsettled start, the watermark's fail-closed reads, rollback refusal, clock independence and the ledger's copy semantics |
| `tests/sandbox-gate.spec.ts` | systemd scope argv, limit verification, cgroup classification, termination predicate, gate handshake and a real gate under a real systemd user scope |
| `tests/sandbox-capacity.spec.ts` | Admission formula, exact boundaries, reservation lifetimes and live `/proc/meminfo` values |
| `tests/sandbox-records.spec.ts` | Atomic operation records, audit log, quarantine and startup-sweep recovery cases |
| `tests/sandbox-git.spec.ts` | Real-Git pipeline: mirror fetch, thin-bundle import via alternates, push, lease, object-count refusal, grant refusals, mirror cap and refresh; host Git credentials under a broker temp `HOME`, including the `host_credential_unresolved` refusal, plus a shallow prepare clone pushing against an absent or empty mirror and the refusals for a shallow boundary or parent nobody holds (the sandbox workspace itself is a full clone of the mirror, because Git ignores `--depth` for a local clone; #304) |
| `tests/sandbox-broker.spec.ts` | Peer identity, CLI allowlists, gh payload scope derivation, broker binding (own grant, cross-ticket reuse, revoked and expired grants, unknown callers, replay, out-of-scope payloads, the K-11.2 allowlist under a grant, the host-plane mode, audit rows) and the real peer-identity helper |
| `tests/sandbox-config.spec.ts` | Sandbox configuration defaults, validation and `machineOf` integration |
| `tests/worker-shell.spec.ts` | Container-backed shell executor: argv/env allowlist, stdin, local fallback, kill and timeout behavior |
| `tests/worker-sandbox.spec.ts` | `WorkerSandboxes`: disabled mode, startup prerequisites, sandbox lifecycle and target resolution, and a startup warning arriving in the process log through the plugin's log sink |
| `tests/log-sink.spec.ts` | #319: the process-log sink against DSH's own `LoggerService`: the self-check line, the guard and watermark notices in the log, the silence without the sink, removal, and the unproven report when a write fails |
| `tests/resume-provisioning.spec.ts` | #303: the Executor's launch preflight for a Worker sandbox it cannot provision, which a resume refuses on instead of handing the Worker a Session whose first command fails |
| `tests/worker-cli.spec.ts` | In-container `gh`/`lark`/`git` clients: lease parsing, branch derivation, fetch-through-mirror, thin-bundle push and its retry, the complete bundle of a shallow checkout, refusals and output handling |
| `tests/acceptance-runner.spec.ts` | C-2 acceptance runner: predicate language and errors, argument parsing, manifest completeness, PASS/FAIL/BLOCKED exits, timeout and cleanup, read-only evidence |
| `tests/sandbox-workspace.spec.ts` | #304 workspace lifecycle over real Git: worktree, absolute-pointer, symbolic-link and separate-git-dir refusals, the container-path clone (origin, branch, fresh Ticket branch, recovered checkout, non-empty and missing-mirror refusals, quoting) and the in-container probe script |
| `tests/sandbox-workspace.integration.spec.ts` | #304 over a real rootless container (skipped unless `DSH_SANDBOX_DOCKER=1`): builds `lib/` and the U15 image, prepares the workspace, and, each with its own container and the real broker, the C peer helper, the host Git pipeline and the in-container Worker CLI: a host worktree refused before any container, `git status` and the in-container check, no host repository mounted, and a brokered fetch, local commit and brokered push. It runs against a rootless Docker daemon, the same requirement the suite gates on (`unavailable()` requires `name=rootless`) |
| `tests/sandbox-docker.integration.spec.ts` | The Docker backend against real Docker (skipped unless `DSH_SANDBOX_DOCKER=1`): start, attest, release, stop, wrong bootstrap digest, restart reconciliation and generation fencing |
| `tests/bootstrap.spec.ts` | The bootstrap release protocol on the built native executable: one valid line, wrong nonce, EOF, partial line and watchdog (skipped without a C compiler) |
| `tests/guarded-adapter.spec.ts` | The DSH adapter: cwd-bound resolution, reads/streams/edits, synthesized and explicit write intents, symlink refusal, unsupported methods, aggregate buffered-read budget and the five-field identity check |
| `tests/guarded-fs.spec.ts` | The guarded filesystem core: path validation, symlink refusal, anchor persistence, create/replace/version semantics, in-process serialization, mode preservation, hardlink and non-regular residuals, limits and a symlink-swap race |
| `tests/capabilities.spec.ts` | The Worker capability checks: path containment, symlink and traversal escapes, glob patterns, resource scoping, subagent depth, fail-closed defaults, and the bounded denial counters that observe them without paths |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/review-model.spec.ts` | The review model and provider (#299): the precedence resolver, provider qualification and its refusals, the effort rules, the credential variables and their resolution through the DSH credential store, the deployment key, the provider-qualified model in the engine identity, and a configured `review.model` reaching the job and the child environment |
| `tests/review-contracts.spec.ts` | The review contract: valid and invalid jobs (repository, SHA, budget, graph path, engine, unknown fields), `headSha` required, key stability with the engine fingerprint, `supersedes`, and result normalization across every outcome and the optional execution-evidence fields |
| `tests/review-engine-identity.spec.ts` | The engine identity contract: the closed backend union, optional engine version, pinned unversioned fingerprint, canonical round trip, persisted `engine`/`engineVersion`/`engineName`, engine-scoped reads, per-engine currentness and unreadable-record refusals |
| `tests/reviewer-workflow.spec.ts` | The independent reviewer workflow (docs/016): the reviewer tool surface has no write, shell, comment, approval or merge tool, and the review path names no mutation step; the author’s Worker, its subagents and its Ticket are refused before any evidence is read; findings keep their stable severity and verdict with a file:line anchor and survive a re-read (digest and canonical text); a re-review names the previous head and reports only its delta, and a stale review is never presented as current; the reviewed head is a detached worktree whose changed files alone are read, with traversal and escaping symlinks refused, and what an interrupted run left behind pruned at startup; and a Runtime reviews a pull request through the host path with no author Worker, stores it once, and leaves the reviewed repository untouched |
| `tests/pr-agent-engine.spec.ts` | The PR-Agent v0.51.0 adapter's mapping and fail-closed matrix: a clean run, missing diff or executable, timeout, non-zero exit, malformed or unsupported JSON, missing output, incomplete coverage, paths and ranges outside the reviewed change, the captured real response, and the adapter's own config exclusion |
| `tests/pr-agent-wiring.spec.ts` | The PR-Agent wiring of #198 (docs/016): the child environment starts empty and holds only allowlisted names however the deployment's own environment is set, and an allowlist naming a token, credential helper or shell variable is refused; an absent `prAgent` block reads as an unchanged deployment; the composed engine runs a fake executable on the reviewed head, maps its finding to `major`, and leaves the reviewed head byte-identical; every adapter refusal stays closed through the composition; a Runtime with PR-Agent configured reviews through `orchestrator_review`, stores `engine: 'pr-agent'` with its version and attribution, reads back on that engine line, keys a version upgrade as a new line, and leaves a Guardian record and its delta untouched; and a deployment with no checkout names the Execution settings and never starts the engine |
| `tests/review-spike.spec.ts` | The G-spike chain (#221): a signed delegation, the host-owned job, a fake PR-Agent run, the stored record, the offline verifier, record tamper, anchor widening, envelope tamper, expiry, scope widening, a producer finding outside the change, and the child-environment boundary |
| `tests/review-invocation-contract.spec.ts` | The CI-independent review invocation contract (#228): the input and output schemas, required fields, closed failure modes, the example workflow's least-privilege separation and the contract's design-only status |
| `tests/failure-receipt.spec.ts` | The failure receipt of #283: a verifier throw still leaves a receipt beside the artifact, every verifier gate is named as passed or not reached, the artifact digest is bound, the sentence is bounded and no stack is written |
| `tests/review-invocation.spec.ts` | The L1 envelope, job derivation and receipt tamper matrix: unmodified pass, edited finding, raw change, lowered usage, smuggled path, missing delegation, wrong pin and unverified mode |
| `tests/review-invocation-cli.spec.ts` | `scripts/review/run.ts` end to end with a fake executable behind the real PR-Agent adapter: library/CLI artifact equality, a deletion, a passing `chain` receipt, refusal artifact and dry run |
| `tests/review-invocation-container.spec.ts` | The container-profile slice of #254: a full `git bundle` produces the same artifact and a passing `chain` receipt as the equivalent checkout, with no temporary directory left behind; a shallow, partial or wrong-range bundle is refused before the engine runs; the provider value is read from the allowlist and a matching supplied secret fails `bundle/no-secrets`; `--profile container` rejects the launcher-owned engine flags; the CLI catch path writes a refusal artifact and exits non-zero, and an unwritable `--out` is reported |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP |
| `tests/runtime-start-lock.spec.ts` | #332 on the host's own path: the real plugin entry started through DSH's plugin activation against a state directory a live process holds, so the start must not return to the loader and must end the process non-zero, with `Lock file is already being held` in the process log |
| `tests/tool-dispatch.integration.spec.ts` | Production `ToolsService.execute` enforcement (2c-2): real `ToolsService`, the shipped `dsh-tool-registry-native` root, real Cordis scopes and real `Sessions` decoration through the serial Agent carrier; the six file-tool names absent from and refused for the Worker, a direct subagent and a nested subagent; local shadow registrations visible in the Agent's own catalog but refused by the real guard with `toolDenied` counters; the guard `toolNotAllowed` and dispatcher `UNKNOWN_TOOL` paths; allowed tools execute; the main Session keeps only its allow list (`skill`) and adds no Worker denials |
| `tests/tool-fs-routing.integration.spec.ts` | Real `tool-fs` routing through the guarded adapter (2c-3): real `dsh-tool-fs`, `GuardedFileSystem` over a real `GuardedRoot`/`TrustedAnchor`, and `LocalFileSystem` for the main Session; per-Session adapter instances and identity checks; Worker, direct and nested subagent read/write/edit in-root effects; full absolute/traversal negative matrix; absolute in-root refusal; wrong-cwd refusal; main Session host effects |
| `tests/subagent-guard-contract.integration.spec.ts` | The R2 P0 guard boundary against the real `@deepseek-ai/dsh-tool-subagent` (0.3.0-rc.4, pinned from a vendored SHA-256-verified tarball): the package's own `apply()` on the real `ToolsService`, native registry and `Sessions` decoration, with a recording provider and route resolver behind the guard; the real tool's argument names (`provider`, `model`, snake_case `reasoning_effort`), the frozen raw arguments the guard sees, a listed triple spawning with exactly that selection, an unlisted pair denied before any provider call, malformed, missing, non-string and ambiguous forms failing closed, and a review Session refused before the provider |
| `tests/session-lineage-matrix.integration.spec.ts` | The adversarial lineage matrix L1-L14 on the real persistence and dispatch path (2c-4): process A persists the main and Worker Sessions plus auxiliary chains (ordinary fork, side, rewind, seeded fork, router-preset root and intermediate, orphan, 64/63 depth chains, incomplete header); process B restores them cold with no Agent from A, runs real `Sessions.decorate`/`limitSubagent`/`lineage` and real `ToolsService.execute`, and asserts the outcome, installed restrictions and guards, catalog and body-call counters for every row |
| `tests/main-session-boundary.integration.spec.ts` | Main Session tool-surface confinement (B1 partial remediation): real `ToolsService`, native registry, Cordis scopes and `Sessions.decorate`; catalog is the 14 `orchestrator_*` tools plus the runtime-only `skill`; removed shell/file/job tools are masked even though the preset scope registers them; real-dispatch refusals against the management token, credentials, state DB and Docker sockets, including `orchestrator_read` resource refusals; runtime skill provenance against planted filesystem `SKILL.md` files in every root with a real `skill-filesystem` control; `agent-instructions` absence on the real pre-step path with a loader control; separate E1/E2 management scenarios |
| `tests/session-bindings.spec.ts` | The host-owned session-bindings writer (#331), row by row against the design's §7 matrix: first bind with `0700`/`0600`; idempotent resume with unchanged `createdAt` and mtime; worker, subagent, reviewer, default and preset-less Sessions refused as `not_an_orchestrator`/`derivedSession` with no fallback to `lead`; `outsideScopeRoot` by component; conflicting and duplicate entries; ambiguous and malformed configuration; the disabled writer and a missing mark reading no file; the dated override (created, refused when lapsed or widening); symlinked file and parent; wrong mode or owner, not repaired; no temporary left on failure; a malformed, oversized or duplicate-containing file; unrelated entries preserved and none removed; injected `ENOSPC` write and failing `rename`; a header that cannot be read; no forbidden import, API, tool or route reached; log lines carrying only the static outcome and reason; rotation retaining the old entry; the operator CLI end to end; and the composition: `src/index.ts` reaches the writer, and a Session announced through the real `agent/created` event is bound through `SessionsHost.writeBindings` |
| `tests/session-persistence.integration.spec.ts` | Real Session persistence and cold recovery (helpers: `tests/helpers/session-persistence.ts`, `tests/helpers/session-persistence-a.ts`, `tests/helpers/ts-register.mjs`): process A creates the main and Worker Sessions through `Sessions.ensure()` over `dsh-session-persistence-jsonl`; process B reads the headers back with no Agent from A, compares the on-disk first record with `stat().header`, and checks the lineage classification and the installed restrictions for the main Session by identity, Worker descendants, descendants of persisted router-preset Sessions (direct and through an intermediate node), an orphan and an independent root |
| `tests/stale-assignments.spec.ts` | Startup reconciliation of stale running Assignments on a seeded Store: explicit ending reasons, live Assignments untouched, and one log line per reconciled Ticket |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for each role, and the shapes and checks of the other main Session tools |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, Tickets that change during deliveries and launches |
| `tests/http.spec.ts` | Every route admitted as service (reads) and operator (reads and scoped mutations), refused for the service principal on every mutation, for an operator without the route's scope, for missing, malformed, unknown, expired, revoked or unclaimed credentials, and on alternate methods and unknown routes, all with the same generic 401 and fail-closed token state; the lifecycle routes issuing, rotating and revoking a credential without a restart, the audit records of every operator mutation and an expired credential failing closed; the scope table agrees with the route table, the Peer-authenticated capability bootstrap with `no-store`, token file creation/rotation/validation and state-directory permission checks, the same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries, the streamed decision log export and the per-rule aggregate export |
| `tests/operator-bootstrap.spec.ts` | The deployment-provisioned bootstrap credential: the private-file discipline of its setting, an incomplete setting failing startup, its adoption as a bounded operator, a fresh instance obtaining its first credential from it and revoking it, and an instance without the setting having no operator |
| `tests/operator-attribution.spec.ts` | Attribution of every operator mutation: the route table agrees with `ATTRIBUTED`, each mutation records its concrete target and the digests of that object around it, two objects of one route stay distinguishable, the undigested routes are stated, and a mutation refused for want of authority records its target without digests |
| `tests/operator-credential.spec.ts` | The operator credential's health entry and its recovery (#387): the entry naming the expiry and reading `error` once it is past, the deployment's file read again and a fresh credential adopted so the next request authenticates, nothing attempted while the held credential is valid, and a missing, malformed or world-readable file leaving the entry `error` with its reason without throwing |
| `tests/operator-lifecycle.spec.ts` | The code-level operator credential lifecycle: identity, scopes, the default and maximum TTL, expiry and revocation failing closed, rotation retiring the old secret, the service credential never admitted as an operator, one attributable audit record per lifecycle change and refusal with the caller as actor and both digests, the JSON Lines trail across a restart, one hash chain continued across that restart with a chain over a pre-existing trail declared as a legacy prefix, and an unwritable trail reported without failing the action |
| `tests/audit-chain.spec.ts` | The tamper-evident management audit (C-3d.1): the SHA-256 chain from genesis with every record's digest recomputed, a changed, reordered, dropped or duplicated record detected, an unchained or legacy-prefix trail reported rather than chained, a line that is not JSON or that RFC 8785 cannot encode refused, a re-sealed link refused at recovery, and a repeated, skipped or missing sequence refused; a record too large for one line or not canonicalizable refused before it consumes a sequence number, a re-opened instance refusing a trail whose sequence repeats or skips, and a trail checked against every earlier checkpoint by both the signer and the verifier; the signer naming the head, revision and prior digest and refusing a broken trail, a broken set or the wrong key; operator-signed Ed25519 checkpoints accepted in sequence and failed closed when missing, malformed, foreign-signed, rolled back, replayed or continuity-broken; and the offline read-only verifier on a copy of a trail — verified at exit 0, modified, truncated, reordered and extended trails, bad signatures, a missing checkpoint and a rollback all at exit 1, an unreadable input at exit 2, with no input file changed |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/federation-verify.spec.ts` | A-side federation discovery: JCS announcement vectors, Ed25519 verification, freshness and scope, rollback/conflict/idempotent receipts and the operator CLI state |
| `tests/federation-lifecycle-state.spec.ts` | Trust lifecycle slice 2: the strict state store and its missing/unreadable refusals, the fixed decision order, heartbeat/content update/rotation, acceptance against the exact pin, byte-identical refusal, the rebootstrap witness order and refusals, and the digest-committed lifecycle fixtures |
| `tests/federation-cli.spec.ts` | The operator CLI of #181 run as processes against temporary stores: `verify-proposal`, `trust-accept` into pin n+1 under the lock with the state and its sidecar, the exit codes, every refusal leaving the store byte-identical, both rebootstraps over the committed witness and announcement vectors, and the watch reader's log, alert de-duplication and missing-store record over the committed fixtures |
| `tests/federation-watch.spec.ts` | The watch derivation of #181: freshness read from the accepted declaration, trust status read from the accept record, the two dimensions never substituting for each other, and the alert hold and `notBefore` |
| `tests/federation-trust.spec.ts` | Trust lifecycle slice 1: the digest-committed fixture manifest, duplicate and escaped member detection, the strict pin and proposal schemas, pin chain/history refusals, the overlap bound, and `verifyProposal` receipts and their stability |
| `tests/action-pins.spec.ts` | The workflow action-pin guard (#199): one valid and one invalid workflow fixture, the release-pin defect of #192/#193 (a 40-character SHA from another repository), a typo, a short SHA, an expression, a missing ref, a non-action, a retracted version, a tag that moved and a workflow whose latest run failed; the strict pin file and the repository's own pins, the resolver's cache and offline refusal with fake `git`/`gh` tools, and the CI lane that runs the guard before the install without changing its gate |
| `tests/docker-context.spec.ts` | The static half of the Worker-image smoke (#200): the repository's own lockfile names no `file:` dependency since #384 moved `dsh-tool-subagent` to the registry, a synthetic lockfile's dependency without a matching COPY is refused with the path and lockfile line (the #196/#197 regression), a path beside the copied directory, an escaping path and a prefix-sharing sibling are not covered, `COPY` continuations and stage copies are read correctly, and the command exits 2 on an unreadable Dockerfile, a missing file or a path outside the checkout |
| `tests/reviewer-image.spec.ts` | The review-engine image policy (#257): the checked-in allowlist parses and admits nothing until a reviewed pull request adds a digest; `latest`, a tag, a tag beside a digest, a bare digest, an unlisted and a retired digest, and another repository are refused; another workflow, ref or issuer, a duplicate id or digest and a malformed field refuse the file; the cosign argument vectors; the verifier's exit codes with a stand-in cosign (no cosign run for a policy refusal, none offline, exit 3 when it refuses or is missing); and the release workflow's triggers, permissions, single `sha-<commit>` tag, keyless identity, attestations, SHA-pinned actions, base-digest build arguments and step env |
| `tests/review-ci-workflow.spec.ts` | The Sandcovery CI review workflow (#258): the triggers and the internal-only condition, the read-only permissions with no write path, the twenty-minute bound, the closed `check` lane, the `review-poc` environment on the keyed lane only, the allowlist-to-`docker run` digest path, the key's single route as `-e OPENAI__KEY`, the container flags, the `if: always()` artifact upload, the receipt verdict and the cleanup; the input helper end to end on a fixture and its refusals; the allowlist's offline refusals the validator lane asserts; and the workflow reader's own refusals and shapes |
| `tests/release-manifest.spec.ts` | The release manifest: the valid document, unknown and duplicate members, an unsupported schema, missing fields, a digest reference that disagrees with `image.digest`, strict SemVer and version ranges, and the canonical signed bytes that exclude the publisher identity |
| `tests/release-announcement-discovery.spec.ts` | The release-asset discovery (#270): a valid pair fetched with one bounded, credential-free request per asset in the release's own directory; every refusal code (missing, non-2xx, oversized by declared length and by streamed body, invalid JSON, unknown, duplicate and unsupported-schema documents, a mismatched pair, a refused asset URL, a redirected answer, a network failure, a timeout); the cache answering without a request while still reading a refused body as refused; and the absence of any panel, token-bearing or API surface |
| `tests/release-admission.spec.ts` | Remote admission of a runtime release: the valid release admitted under a pinned identity and nothing admitted while the identity is unpinned; tampered digest, wrong identity and issuer, wrong workflow and ref, incompatible platform/Node/DSH/broker, duplicate and lower sequence, operator rollback, missing bundle/attestation/SBOM, and the operator CLI over fixture files |
| `tests/announcement-policy.spec.ts` | The announcement verification policy (#271): a valid announcement verified against a manifest from the repository's own generator and the facts it reports, then one named refusal per case — an unpinned or wrong signer, a wrong issuer, an unverified bundle, a manifest digest that does not cover the signed bytes, a readable manifest that is not the signed one, an image reference the manifest does not publish, projection and source-commit mismatches, an unknown platform requirement, the manifest's own incompatible ranges, an expired announcement kept as context, replay, a same-scope downgrade, an adopted floor, a lower sequence in another scope recorded as a conflict, and a participant-key signer verified and refused |
| `tests/announcement-receipt.spec.ts` | The split receipt and its records (#271): the `verified`/`claims` split never mixing prose into verified facts, the stated limitation, the canonical text, the strict schema, stable de-duplication file names per tuple, one write-once receipt and record answered by the stored copy on a replay, a refusal recorded with its codes, the retained record as the next decision's operand, the adopted-release record read and never written, and a store that fails closed on a file that is not the document it should be |
| `tests/announcement-verify.spec.ts` | The announcement verifier CLI (#271) over fixture files and a temporary store: exit 0 with one receipt and one record and no other effect, exit 1 for a refusal that writes a receipt and no record, a replay answered without a new write, an expired announcement kept as context, an adopted-release record left byte-identical, exit 2 for a bad invocation, the process under the current Node loader, and a source scan proving no image pull, container, write outside the store or adopted-release write |
| `tests/announcement-state.spec.ts` | Revocation, equivocation and conflict records (#272): a sealed revocation round-tripping through its canonical text; the schema, duplicate-member, id, signer-binding and future-instant refusals; a valid revocation of a known release, an unpinned signer, an unverified bundle and an image the signer did not sign; one revocation from two sources and two withdrawals of one target kept apart; a stored revocation with its source and a replay that extends rather than replaces it; a revocation of an unknown target kept as evidence while absence and expiry revoke nothing; a revocation of an adopted release that raises a local alert with every runtime effect false and leaves the adopted record byte-identical; an equivocation pair recorded with both sides and opposite sighting orders, refused both ways; a refused receipt that is not a side; the #269/#271 refusal carried as one closed code; a lower sequence and a sequence below the adopted floor recorded as conflicts; a store that contradicts itself; and a documented sentence and a case for every code in both vocabularies |
| `tests/release-announcement.spec.ts` | The runtime-evolution announcement (#269): the v0.0.6-style vector round-tripping through its canonical text, the domain-separated id that is deterministic and changes with every covered field, and the negative vectors for a malformed or foreign-member schema, duplicate keys, wrong digest framing, an incomplete `dsh`/`node` range, a wrong signer or algorithm, a bundle the document does not carry, and invalid, future or expired timestamps |
| `tests/fixtures/release/` | The release fixtures: the valid manifest the negative cases change by one member, and the trust, member and rollback documents the verifier's CLI reads |
| `tests/fer-poc/stage-a.spec.ts` | The FER Stage A PoC: the captured control bundle, the tamper matrix, the initiator/validator context separation, and the opt-in end-to-end run against a FER checkout |
| `scripts/fer-poc/stage-b-live.ts` | Stage B live orchestration: one real generic workload (TypeScript typecheck on uploaded sources) through the live backend, raw evidence preserved and validated by the same DSH validator |
| `tests/fer-poc/live-backend.spec.ts` | The live backend's request-byte delivery, environment sanitization, trusted configuration and deadline behaviour, against a local subprocess instead of a provider |
| `tests/routing.spec.ts` | The task class the host derives, the route a class and a Ticket resolve to, the routing defaults that keep old settings and Tickets working, and the guarantee that no model input sets a class |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to, regret facts and the per-rule aggregate |
| `tests/visual-capture.spec.ts` | The #175 visual capture: the pinned scenario, the page started without a DSH host, management token or external request, no browser package in the workspace, the one local command, the workflow that captures both sides and keeps them as artifacts without a pixel gate, and its runbook |
| `tests/pap-adapter.spec.ts` | The PAP adapter of 019: the RFC's canonical and digest vectors, packing and each refusal code, the verifier boundary against a test double (absent, unpinned, mismatched, no report, another package), the receipt's fields and the five tamper cases over one packed package |
| `tests/pap-real-verifier.spec.ts` | The independent check of 019, skipped unless `PAP_VERIFIER` and `PAP_VERIFIER_SHA256` name the pinned PAP v0.1.0 artifact: the control package passes with full coverage, a changed decision record, Policy digest, artifact, release identity or checkpoint fails, a missing artifact and an unpinned or absent verifier fail closed, and a second run is identical |
| `tests/pap-window-cli.spec.ts` | The PAP CLI and window reader of 019: the export through a loopback stub and the consumer contract, the settings snapshot's refusals, the release identity, the CLI's exit codes and the report text |
| `tests/github-app-manifest.spec.ts` | The private `agent-federation` App manifest: the fleet wake-only webhook URL, the organization manifest-flow page, read-only permissions and admitted events, and the runbook/server/avatar assets |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/prompt-packs.spec.ts` | The Slice A matrix of the prompt-pack contract: fixed RFC 8785 and identity vectors, the role allow-list refusals, tampering, baseline and schema compatibility, malformed and oversized artifacts, and read-only surfaces that leave a registry unchanged |
| `tests/prompt-packs-cli.spec.ts` | The operator entry point `scripts/prompt-packs.ts`, run as a child process: list, inspect and verify, and the exit codes of a wrong invocation and a missing registry |
| `tests/prompt-pack-preview.spec.ts` | The Slice B B1 preview: the scoped result with the other role preserved byte for byte, removed and overwritten parts, a fixed `result_digest` vector, the `stale_base` refusal, no reserved revision, no file written and no store reached, and the read-only `preview` command's exit codes |
| `tests/prompt-pack-admission.spec.ts` | `runtime/admission` composed by the real `promptParts()` for the orchestrator and never for the worker |
| `tests/prompt-pack-pilot.spec.ts` | The #242 pilot: the committed `packs/worker/worker-pilot/0.1.0` verified clean by the CLI with `admission_composition` reported and nothing unchecked, a one-byte payload change refused as `content_mismatch`, a baseline hash and an unknown `plugin_version` refused as `incompatible_baseline`, and no pack file written |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/executor-base.spec.ts` | The stale-base verdict as a pure function (behind, equal, not the reference when ahead or unrelated (#339), missing ref or probe) and its Git reading against a real local remote, with the refusal naming `workspace_base_stale` and the refresh; #317's per-repository resolution: template expansion, the single clone's repository, roots, and a Ticket in one repository never compared with another's clone; and #390's repair of the base clone's own config before preparation (removing `credential.*` and `http.*extraheader`, naming each file and key, preparing from the repaired clone, a clean clone logging nothing, and `base_unrepairable` when the config cannot be read), and a stale clone's tracked changes named in the launch refusal (#406) |
| `tests/refresh-base-clones.spec.ts` | The base-clone refresh script (#399): only *tracked* changes skip a clone, an untracked `.worktrees/` is refreshed instead, the mutation and its undo, the deploy-managed checkout and a clone off `main`, and the consecutive-skip count on the clone's own line, reset by a different reason or a refresh, per clone and with a run restricted to one clone, and — #406 — the changed paths named on that line with the first three shown and the rest counted, over a real local remote |
| `tests/executor-base-wiring.spec.ts` | The #320 wiring of `checkBaseClone`, driven through `runAsWorker` over the subprocess service in the configured directory with the worker environment, against a throwaway bare remote and a clone under a temp root: behind (naming the branch, both commits and the count, with the stale message's path, branch, commits behind and refresh, which makes the clone current), current, ahead (refused as `base_not_reference`, with its branch, both commits, the count and the reset; also on another branch, on a branch with no commit of its own, and detached), unusable (a directory that is not a repository, a path inside another repository, and an absent path, each named as configured rather than as a normalised guess), and skipped for a branch the clone does not track, a repository with no remote and one with no commit |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/per-ticket-gh-shim.spec.ts` | The first slice of per-Ticket capabilities (#101): a Ticket's `gh` and git credential helper act only in the repositories it carries, the set (not the repository) is the unit, an empty statement refuses everything, a Ticket without a statement keeps the deployment's authority and logs it, a call from outside every Ticket or from a Ticket no longer live is refused, and a DSH permission preset is a sandbox mode and an approval policy only |
| `tests/capacity-route.spec.ts` | The read-only per-instance capacity route: the `dsh-fleet-instance-capacity/v1` payload, `available` clamped at zero, a paused instance and a setup problem returned as `place` and `code`, the always-`unknown` budget, the health entries, the profile-name instance id and its `null` fallback, the inspection scope an unauthenticated or narrowly scoped caller lacks, no token, secret, host path, prompt or host metric in the answer, and `/state` unchanged |
| `tests/preflight.spec.ts` | Engine range comparison, the startup rejection outside the declared DSH and Node ranges, DSH version lookup, and the prototype commit |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh`, including `state-dir`/`profile-port` resolution and reading/sending the management token with retries while it is missing |
| `tests/decision-export-consumer.spec.ts` | The independent decision export consumer: schemaVersion 1 and 2 contract fixtures for decisions, dispositions, regret facts, empty, mixed, optional linked data and malformed/unsupported records; bounded streaming, summary and lookup; fail-closed token and loopback URL handling; and an integration run against the streamed endpoint over HTTP |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, capability-token bootstrap and in-memory sending, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/panel-gate.spec.tsx` | The panel's mutation gate: the `operatorRequired` answer is recognized as the read-only credential's refusal and no other failure is, the first refusal raises the gate, and from then on mutations are not sent while reads keep working |
| `tests/panel-operator.spec.tsx` | The operator's side of the panel (#344): a read-only tab says so and offers the field, a pasted credential the host admits makes it mutable and is never stored, a widening save asks for a reason and resends the same save with it (shown in the block's history), a malformed or refused credential is reported and never sent, and the write scopes are spelled out |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/diagnostics-core.spec.ts` | The five closed diagnostics queries against a real Store database: every closed finding code, budgets/caps and partial completeness, pagination, optional health/probe behavior, privacy sentinels, corrupt-source 503 mapping and side-effect-free read-only execution |
| `tests/diagnostics-gate.spec.ts` | DiagnosticsGate default-disabled startup/request behavior, no mounted route while disabled, fail-closed prerequisite and per-request fact injections, and route registration only after verification |
| `tests/diagnostics-handler.spec.ts` | Host diagnostics handler authentication and generic errors, GET-only/no-store private sink, gate fail-closed before dispatch, mounted binding, and `diagnostics:read` credential rejection across every management/mutation route |
| `tests/diagnostics-cutover.spec.ts` | Read-only baseline inventories/digests, cutover establishment refusals, conservative classification (never post-cutover/mitigated-by-m1) and invalidation/no-carryover rules |
| `tests/diagnostics-harness.spec.ts` | M1 adversarial probe catalogue and fail-closed classification (host/mock/violation/unavailable/error never PASS), strict denied-vs-unavailable probe classification tests (ENOENT, EXDEV, absent sockets/processes, live sockets, EACCES), plus host-held evidence ownership, protected-path and tamper checks |
| `tests/diagnostics-operator-verifier.spec.ts` | The #35 M2 consumer adapter against real `ManagementPrincipals` (admission, no broad-token fallback, wider scopes refused, rotation/revocation), the claim-gated handler mounted only after verification, and the refusal a `diagnostics:read` credential gets on every management route |
| `tests/diagnostics-dependency.spec.ts` | Diagnostics handler dependency direction and forbidden-module checks, closed five-query/SQL allowlist and no diagnostic tool registration |
| `tests/diagnostics-mode-a.spec.ts` | Mode A built N-API addon: real executed-VM-opcode counting and interruption, wall/row/byte caps including native oversized-single-cell rejection before JS materialization, worker fallback, read-only writes rejection and addon digest verification |
| `tests/diagnostics-mode-b.spec.ts` | Mode B helper on Linux: user/mount/network/IPC/PID namespace bootstrap with PID 1 alone in the cgroup, seccomp process-control denial, separate wall vs 1 CPU-second limits, memory/pids cgroup events, bounded parent line memory with oversized-value truncation, reaping/cgroup cleanup, isolation/attestation, read-only WAL snapshot with concurrent writer and fail-closed missing/unreadable WAL/SHM |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |
| `tests/docs-index.spec.ts` | The documentation entry-point guard: every document reachable from the index or a capability page, every link resolving, the README and capability tables agreeing |

`tests/fixtures/` holds what several tests share: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved deployment; `git.ts`, the environment of every git the tests start, which names no repository; and `async.ts`.

### Broker request binding (K-11.1)

**Status: implemented at the code level (C-3e.1, #119). Not an OS or UID boundary; not a
per-Ticket credential (K-11.3).**

This section describes the broker request protocol version 2 and the point-of-use authorization the
U16-C broker performs for every broker-mediated operation (`gh`, `lark`, `git.fetch`, `git.push`). It
implements the contract fixed in section 6.2.1 of the host/plugin trust-boundary ADR. It does not
change the K-11.2 operation allowlist, the management API, the diagnostics of #62 or the reviewer
workflow.

#### What changed and why

Before this change the broker authenticated a **connection**: the host peer-identity helper read the
helper process's `SO_PEERCRED` and cgroup, the broker checked that the peer sat in the attested
Assignment container, and the per-Assignment capability (`v`, `instanceId`, `ticketId`,
`assignmentId`, `generation`, `containerId`, `nonce`, `expiresAt`) tied that connection to one
Assignment generation. That answered *"is this the Assignment's container?"*. It did **not** answer
*"may this caller perform this operation, in this repository, under which grant, right now?"* — the
request header carried `op` and raw `argv`/`refs`, and the same capability authorized every
allowlisted operation for the whole life of the Assignment.

The broker now also answers that question on **every request**, against the operator's current
authority rather than a snapshot from container start.

#### Request envelope (protocol version 2)

Framing is unchanged (`DSHB`, big-endian header length, JSON header, optional raw payload). The header
now carries, in addition to `v`, `capability` and the operation fields:


The capability gained an optional `grant` claim (`{grantId, grantGeneration}`) tying the transport
credential to the authority it may name. A capability that names no grant, or names a different one
than the request, is refused as a capability mismatch.

A request that omits or malforms any envelope field is refused at parse time with
`invalid_request`, before any authorization step runs. Version 1 requests are refused.

`src/sandbox/protocol.ts` holds the framing and the envelope parser; the Worker CLI
(`src/sandbox/worker-cli.ts`) builds the envelope for every `gh`, `lark`, `git fetch` and `git push`
it sends.

The envelope, the grant record and the refusal codes render as follows:

| Envelope field | Content |
| --- | --- |
| &#96;peer&#96; | The claimed caller principal: `{kind, instanceId, accountId}` |
| &#96;ticket&#96; | `{ticketId, ticketGeneration}` |
| &#96;assignment&#96; | `{assignmentId, assignmentGeneration}` |
| &#96;grant&#96; | `{grantId, grantGeneration, role}` |
| &#96;nonce&#96; | A fresh per-request nonce (8 to 128 characters) |
| &#96;scope&#96; | The operation scope the caller declares: `{repository?, refs?, head?, destination?}` |

| Validation step | Refusal |
| --- | --- |
| Helper secret | connection closed without a response |
| Derived peer identity | `peer_not_found`, `peer_not_in_container`, `peer_uid_mismatch`, `peer_identity_unreadable`, `peer_changed` |
| Capability and its grant claim | `capability_malformed`, `capability_signature`, `capability_expired`, `capability_mismatch` |
| Claimed versus derived principal | `principal_mismatch`, `principal_unknown` |
| Current Ticket and Assignment generations | `binding_stale` |
| Grant identity, revocation, expiry, principal | `grant_unknown`, `grant_revoked`, `grant_expired` |
| Role, operation and derived scope (a declared value that contradicts the payload is refused) | `grant_scope` |
| Per-request nonce, and the capability the host issued for the grant | `replay_detected`, `replay_cache_exhausted`, `capability_mismatch` |
| Dispatch and audit | none: the operation runs |

#### The grant record

A grant is an immutable record held by the host grant authority (`GrantAuthorityStore` in
`src/sandbox/grant.ts`), never in the Worker container:


The runtime (`WorkerSandboxes` in `src/app/worker-sandbox.ts`) issues one grant per Assignment from
the same facts that bound the Assignment's Git pipeline, its `gh` repository pin and its `lark-cli`
connector (`fetchRefsOf`/`pushRefsOf` of the Git grant, the deployment repository, the connector). A
grant therefore narrows the deployment account's reach to the Ticket's portion of it; it never widens
the K-11.2 allowlist.

#### Validation at point of use

For every request the broker performs these steps in order and refuses with a stable code. No step is
skipped because an earlier one passed.


The **request nonce** is the replay key, recorded only after every other check passed, so a refused
request never consumes a nonce it was not entitled to. The **capability** is not a per-request key: the
container holds one credential file for its whole Assignment and re-reads it for every command, so a
capability whose nonce were spent would allow exactly one request per Assignment. What binds the
capability to its authority instead is the host record of the one grant it was issued for: a capability
obtained for one grant can never be presented to act under another (`capability_mismatch`), and that
record is dropped when the Assignment is retired.

The replay cache is host-owned, lives in the `workerSandbox` runtime and is shared by every Assignment
broker. It **never forgets an accepted nonce while the credentials that could replay it are alive**: a
full cache refuses the next request (`replay_cache_exhausted`) instead of evicting an old nonce, and
entries are dropped only when the Assignment is retired (which retires its grant and its container's
capability) or by an explicit operator clear.

**Derived scope, not the declared one.** The repository, refs, head and destination are derived from
the payload itself (`ghRequestScope` in `src/sandbox/commands.ts`, the refspecs of a push, the ref run
of a fetch) and checked against the grant. The `scope` the caller echoes must agree with that
derivation; it is never the source of truth. A `gh` payload whose repository or `git/refs/heads/<head>`
the grant does not name is refused as an out-of-scope request even if it would pass the allowlist.

**Repository-scoped reads name their repository.** `gh search` must pass `--repo`, because it is not
bound to the commit repository the way other commands are, and an `api users/<login>` endpoint is
refused: neither can be attributed to the grant's repository, and a grant authorizes operations in its
repository, never account-wide reads. `gh status` — the account-wide dashboard — is not on the
allowlist at all: no grant carries an account-wide scope, so no grant could cover it.

**One account for the principal and its grant.** The runtime derives the container's caller principal
and its grant's principal from one helper, so a deployment without the account variable does not end up
with a grant for one account and requests from another (which would be a principal mismatch on every
request).

**Identity is transport, grant is authority.** A valid `SO_PEERCRED` peer with a valid capability and
no matching grant is refused as an unknown grant: this is the confused-deputy case (S-16). A missing
grant is never replaced by a default for the Assignment.

**Review-thread resolves are withdrawn.** The `gh api graphql` allowlist admits no mutation at
all, and every `gh api graphql` or `gh graphql` request is refused, so the broker exposes no review-thread
mutation, reply-bound or otherwise. Slice 0 of #153 withdrew the earlier reply-bound
`resolveConversationFromComment` admission together with the Worker tool that used it: no reviewed
replacement resolve service existed, and the path could not establish its target end to end. A GraphQL
mutation can return only with an approved replacement design and its own tests.

The REST reply path is unchanged: a Worker answers a review thread on its root comment with
`gh api repos/<owner>/<name>/pulls/<number>/comments/<comment>/replies`, which the allowlist still admits and,
like every reply endpoint, the broker pins to its repository. Human review findings stay open and are
answered in their thread, never resolved by a Worker.

The same validation, as a list:

- **Step 1.** Helper secret; an unauthenticated helper connection is closed without a response.
- **Step 2.** Derived peer identity: the peer uid and cgroup must name the attested container.
- **Step 3.** The capability signature, expiry, instance, Ticket/Assignment/generation/container binding, and the grant claim it names.
- **Step 4.** The claimed principal equals the derived one, and its kind is accepted.
- **Step 5.** The requested Ticket and Assignment are the capability's and are currently active with the requested generations.
- **Step 6.** The grant exists with that generation, is not revoked, not expired, and belongs to this principal, Ticket and Assignment.
- **Step 7.** The role is in the grant audience, the operation is in the operation set, and the payload's derived scope is inside the grant's scopes.
- **Step 8.** The request nonce was not seen for this Assignment generation.
- **Step 9.** The dispatch ticket minted for this decision is accepted by the dispatch authority, which linearizes the operation (`started`), and one audit row names the caller, the binding, the grant, the decision revision and that linearization.

The grant record, as a list:

- **Identity.** A `grantId` and `grantGeneration`; a newer generation of the same id supersedes older ones, so a Worker cannot wait out a revocation.
- **Binding.** One Ticket id with its generation and one Assignment id with its generation; no grant spans Tickets.
- **Principal.** The one principal the grant is issued to; a grant is not transferable.
- **Audience.** The roles (`worker-tool`, `control-plane`) and the Ticket/Assignment generation ranges it covers.
- **Scopes.** The repository, the fetch refs, the push refs, the heads `gh` may reach through their `git/refs/heads` endpoints, and the connector destinations.
- **Revision.** Monotonic, bumped by every revocation.
- **Times.** The issue time and a mandatory expiry, never later than the capability that carries it.
- **Revocation.** When and why it was revoked, checked per request.
- **Basis.** The Policy version the grant derives from.

The host grant authority keeps its own copy of every record and hands out copies: `issue`, `grant` and
`list` return fresh objects (including nested scope, audience and principal data), so host code that
mutates what it received changes its own view and nothing the next authorization decision reads.

#### Host-plane caller

The broker supports a `control-plane` mode for a caller in the DSH host plane asking for a Ticket's
operations in process. In that mode the broker accepts only a `coordinator` principal, and only from
the broker's own process (the helper reports the peer pid, which is the broker's own pid for an
in-process caller); any other peer is refused as `principal_unknown`. The pid is a host-plane
invariant, not a container attestation: a container peer always reports a different pid, and in
production a container socket is a separate broker instance in Worker mode.

No host-plane grant is issued by the runtime yet, so a host-plane request is refused as
`principal_mismatch` until one is — an explicit absence, not an implicit allowance. The mode is opt-in
per broker (`BrokerHost.mode`) and defaults to `worker`.

#### Audit

Every decision appends one `<BROKER_FS>/operations/audit.jsonl` row. Rows now also carry the
principal, `ticketGeneration`, `assignmentGeneration`, `grantId`, `grantGeneration`, `role` and
`grantRevision` alongside the existing `op`, `result`, `code`, Assignment and byte fields. No secret,
token or capability value is ever written.

#### What this is not

- **Not an OS boundary.** K-1/K-2 remain absent: the checks are code in trusted host code.
- **Not a per-Ticket credential.** The broker still acts with the deployment account (the O-C3
  residual in the federation-boundary baseline document); K-11.3 (a per-Assignment installation token) is
  required before the residual can be called closed. A grant filter over the deployment session still
  lets a broker bug spend the whole session.
- **Not the whole of section 6.2.2's deployment shape.** Authorization freshness and the dispatch
  linearization point exist at the code level (K-11.4, the next section). The dispatch authority is
  still the same process as the coordinator — one lockfile-scoped SQLite store and one revocation
  barrier, not a separate `dsh-creds` service over the watermark channel (D1/D9) — and K-11.3 remains
  absent.

### Authorization freshness and dispatch linearization (K-11.4)

**Status: implemented at the code level (C-3e.2, #120). Not an OS or UID boundary, and not a separate
credential-broker service.**

This section describes how a broker decision stays current and when an operation becomes irrevocably
started. It implements section 6.2.2 of the host/plugin trust-boundary ADR and the watermark decision
D9 ([#121](https://github.com/agent-federation/dsh-superagent-prototype/issues/121)). It does not
change the K-11.2 operation allowlist, the grant record or the protocol version.

#### The dispatch ticket and the linearization point

An allowed decision does not dispatch. It **mints a single-use dispatch ticket**, and the operation
starts only when the dispatch authority accepts that ticket:

1. **Decide** (`bindGrant`, inside the barrier). After every section 6.2.1 step passed, the broker asks
   the dispatch authority for a ticket bound to the current authorization revision, the current state
   tuple `s` and the **operation digest** — a digest over the operation kind, the Assignment generation
   and the payload (for a `git push`: its refspecs and the bundle size, because the payload streams in
   after the header). A freshness failure, an unresolved earlier start or a replayed ticket refuses
   here, before the request nonce is consumed.
2. **Start** (after the payload is complete, before any external command). The dispatch authority
   reloads the current revision and `s` under the revocation barrier and refuses when the ticket is
   unknown, already started (single use), revoked, expired, issued for another digest, or when the
   revision or the tuple moved. Only then does it consume the ticket's nonce, mark it `started` and
   record `linearizedAt`. **That commit is the linearization point**, deliberately before the call.
3. **Act.** The broker performs exactly one external operation, never retried under the same ticket.
4. **Settle.** The ticket is recorded `settled` or `failed`. A revocation that arrived meanwhile stays
   recorded as `fencedBy`, so an operator sees which in-flight calls it interrupted.

The ticket's secret nonce never leaves the host: the ledger keeps it, and the audit row records only
the ticket id and the operation digest.

#### Revocation and start are serialized

`DispatchAuthority` holds one synchronous **revocation barrier**; `issue`, `start`, `settle`, `revoke`
and `cancel` all run inside it, and a nested acquisition joins the held one. So exactly one of these
holds for a revocation and a start:

- **The revocation commits first.** It bumps the revision, marks every `issued` ticket of the grant
  `revoked` and publishes the watermark. The start that arrives afterwards finds its ticket revoked —
  or, when the decision has not been made yet, finds it refused as `authorization_stale` — and the
  operation **never runs**. This is the ordering section 6.2.2 names: decide at `N`, revoke at `N+1`,
  start — refused.
- **The start commits first.** It consumed the ticket at revision `N`; the revocation then observes it
  as already started, records `fencedBy` and cannot deny it retroactively. The operation **started
  before** the revocation in the observable order.

The runtime drives a revocation through `WorkerSandboxes.revoke`: it publishes the next watermark
revision first (a failed publish refuses the revocation rather than applying it invisibly), then fences
and revokes the grant's tickets, advances the authorization revision and revokes the grant record. A
new Assignment advances the revision the same way when its grant is issued.

#### A crash between the start and the call

A `started` ledger entry with no `settled` one is **unresolved**. The authority refuses every new
ticket for that grant (`outcome_unknown`) until an operator reconciles it — including after the
started ticket's own expiry — because there is no automatic "assume it did not run". An operation that
threw after its start settles as `failed`, and the broker answers with its own code plus
`"outcome": "unknown"`, so a caller never mistakes it for a refusal that can simply be retried. The
ledger and the audit row (`operations/audit.jsonl`) carry the decision basis — `authorizationRevision`,
`s`, `grantId`/`grantGeneration` — the ticket id, the operation digest and `linearizedAt`, so both the
decision and the exact point at which the operation became irrevocably started can be reconstructed.

#### The freshness watermark

The freshness source is a **host-owned, signed, monotonic watermark file**, the decision D9 makes:

| Property | Value |
| --- | --- |
| Path | `<stateDir>/credentials/freshness-watermark.json` |
| Owner and modes | The credential account owns the file (0600) and its directory (0700); this deployment runs the dispatch authority under that account |
| Content | `{body: {v: 1, revision, revocationEpoch, updatedAt}, signature, previous}` |
| Signature | `hmac-sha256:` over the compact JSON of `body`, compared in constant time |
| Commit | fsync a temp file, then rename it into place, under the revocation barrier |
| Read | Under the revocation barrier, before every decision and every start; the path must be absolute and free of `..` segments |

The probe is fail-closed. It refuses — `authorization_stale`, never an extension — when the file is
missing, is not a regular file, is not owned by the service user, is readable or writable by another
user, is not valid JSON, is incomplete, does not verify, is **older than the highest revision this
authority already accepted**, or **does not match the coordinator's current revision**. Only an absent
file may be created by a first publish; a damaged one is never silently replaced. Ordering is decided
by `revision` alone, never by wall-clock time, and `expiresAt` is checked in addition, so a skewed clock
can neither revive nor extend a ticket.

**Failure mode.** A failed freshness probe refuses every credential-bearing operation of the instance
(`authorization_stale`) and appends the refusal to the audit trail. There is no path that starts an
operation without a verified watermark.

#### What this does not do

- **Not a separate dispatch-authority service.** The dispatch authority, the coordinator state and the
  watermark live in one process and one lockfile-scoped store. D1/D9's separate `dsh-creds` account and
  service are not provisioned, so the barrier is a process barrier, not an OS one: a same-UID process
  can write the watermark and the store, which is the K-1/K-2 gap this ADR keeps open.
- **Not a transparency log.** The signature detects a rollback of a version this authority already
  accepted, not a forged file from a holder of the key; that is the credential-domain residual D9
  accepts.
- **Not K-11.3.** The broker still acts with the deployment credential: the ticket orders and fences an
  operation, it does not narrow what that operation could reach.

#### Migration from protocol version 1

The wire protocol version is 2. Anything that spoke version 1 to the broker must change:

1. **Every request** must carry `peer`, `ticket`, `assignment`, `grant`, `nonce` and `scope`; a
   version 1 header is refused with `invalid_request` and no operation runs.
2. **Capabilities must name a grant.** A capability without a grant claim authorizes nothing. The
   host grant authority must issue the grant before the capability, and the capability's expiry is
   set to the grant's expiry.
3. **The container's credential file.** The file written by `dsh-write-capability` now carries two
   lines: the capability, then the non-secret binding JSON, with fields `v`, `instanceId`, `ticketId`,
   `ticketGeneration`, `assignmentId`, `assignmentGeneration`, `accountId`, `grantId`,
   `grantGeneration`, `fetchRefs`, `ghRefHeads` and `destinations`. The CLI reads both lines from
   that file by default and may be pointed at another one with `DSH_BROKER_BINDING`. The Worker CLI
   reads the first line as its capability and the second as its binding; an absent or malformed
   binding is a local refusal and nothing crosses the socket.
4. **Operations no longer default to "everything the Assignment can do".** A `git fetch` without
   positional refs must declare the refs it reads (the binding's fetch refs); a `git push` must
   declare exactly the refs it writes, and its mirror refresh declares the same one. The declared
   `lark` destination must be the connector the payload names.
5. **The upgrade is not rolling within one Assignment.** The broker, the runtime and the container's
   Worker CLI must come from the same release. An old container CLI against a new broker is refused
   as an invalid request; a new container CLI against an old broker is refused by that broker's
   version check. Roll the release, then recreate running Assignments (their sandboxes and grants)
   with the normal reconciliation, which stops and re-creates containers whose image or configuration
   digest changed.
6. **No data migration.** Grants live in process memory; a restart invalidates all of them and every
   Assignment sandbox is recreated with a new grant (the existing generation fence already does this).

#### Code map


## Persistence

One SQLite file, `<stateDir>/orchestrator.sqlite`, which only the Store opens.

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, those whose Executor acknowledged or answered it, and a regret fact when its Ticket's pull request was reverted | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution, Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `decision` | Decisions, by Thread | Engine |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it. The `decision` and `disposition` tables also have expression indexes on `(json_extract(value, '$.at'), id)`, created idempotently when the Store opens, so the decision log export scans each in time order and merges the two cursors without a temporary sort.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Worker capability denials | `capability-denied:<ticket id>`: bounded per-Ticket tool and refusal-class counts, never paths or arguments; grows only with Tickets. `capability-denied-aggregate`: one bounded total and per-tool aggregate that `GET state` reads without scanning historical Ticket counters |
| Reviews | `review-record:<repository>#<pr>@<baseSha>..<headSha>:<engineFingerprint>`: one review of one pull request at one head under one engine, written once and never overwritten, with its findings, digest, previous head and delta. `review-heads:<repository>#<pr>`: the heads that pull request was seen at and the host's generation of each, the only record that orders them. Both grow with review activity (docs/016) |
| Source state | Read positions such as `github-cursor:<number>`, PR CI fingerprints and seen Feishu-topic messages; keys begin with the kind or `thread-` plus a Thread key |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases. A database of a newer version refuses to start; `src/app/migration.ts` upgrades a database of the pre-release schema 10 once, at start, and refuses an older one.

## Model-facing interfaces

### Main Session tools

The main Session has 16 application tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_continue`, `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Review a pull request | `orchestrator_review` |
| Configure | `orchestrator_settings_save`, `orchestrator_sync`, `orchestrator_prompts_save` |

`orchestrator_route` accepts 1–20 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority.

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

`orchestrator_review` asks the host to review a pull request this Session did not author, or, with `head_sha`, reads back the stored review of that head; the author's own Worker tree is refused, and the host reads the evidence itself (docs/016). A review is advisory: it approves, merges and changes nothing, and the main Session or a person decides what to do with its findings.

Besides its own `orchestrator_*` tools, the main Session has only DeepSeek Harness's `skill` loader, limited to runtime-registered `dsh-superagent-*` skills. Its router preset mounts no shell, filesystem, job, `agent-instructions` or filesystem skill discovery tools (B1 partial remediation). This is tool-surface confinement, not OS isolation: U16/B1 remain open.

### Presets and wait limits

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`), which has no shell or job tools. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or `WORKER_PRESET` for a worker.

The `noWait` guard in `src/app/sessions.ts` is kept for any inherited shell or job tool (the router preset currently mounts none): it refuses main-Session shell commands that invoke `sleep` at a command position, shell `timeoutMs` above 30 seconds, and `job_output` waits above 5 seconds. Reports and job results arrive automatically, so waiting only delays incoming candidates.

Existing main Sessions on `standard` also need explicit timeouts for foreground commands and job waits; otherwise that preset's defaults hold the step for 60 and 30 seconds respectively. The host determines the current preset through `presetForSession`, falls back to the Session projection or header, and assumes `standard` if it cannot read the value.

### Executor tools

Each Executor has six application tools:

| Tool | Purpose |
| --- | --- |
| `orchestrator_read` | Read resources available to its own Ticket |
| `orchestrator_ack` | Acknowledge a request |
| `orchestrator_report` | Report progress or an outcome, binding a pull request under the pull-request rules |
| `orchestrator_thread_unrelated` | Drop an unrelated attached Thread, hand back its owned follow-ups and tell the main Session why |
| `orchestrator_thread_follow` | Subscribe to a related Thread for context and tell the main Session |
| `orchestrator_trigger_handback` | Hand back a message once, with a reason carried by its candidate |

A hand-back returns `queued: false` if another Ticket still owns the message, or this Ticket never owned it. For example, a bot message went to Eval independently.

The worker preset is defined in `cordis.patch.yml` and selected through `WORKER_PRESET`. `WORK_TOOLS` in `src/app/sessions.ts` retains available file, search, shell, job, web, skill, todo and subagent tools. Workers do not receive tools for asking or presenting to a person, changing the profile, scheduling work outside worker slots, starting or messaging other Sessions, or editing external documents. Tool calls are refused after the Ticket ends.

### Result shapes and assessment context

Routing results use `{decision?, reason, ticket?}`. `orchestrator_route` returns `{results}`, preserving item order and adding each item's `trigger_id` and `kind`. Invalid or refused items return `refused` and a reason without stopping the batch.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept, assessment or `orchestrator_ack`.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/…`, `github/…` | Original Source records, described in the Source skills |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md`.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Manager edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.
