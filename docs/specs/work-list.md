# Work list

The work list is the one place where a Chief reads what is pending: the Pending block of `chief_roster`. This spec records the Chief to-do side panel that existed at base commit 310043a and its removal.

## Terms

| Term | Meaning |
| --- | --- |
| Pending block | The "Pending:" lines of `chief_roster`: threads with a next action, then open todos. |
| Missing-Report line | The Pending line for a managed row whose current turn ended idle without a `chief_report`. A worker row or the owner of a plan chain can get it. |
| Plan chain | An original planner, its plan advisors and its revisions. |
| Owner | The one row of a plan chain that renders the chain's Pending line. |
| Todo | A row of the `chief_todos` table. A Chief adds it with `chief_roster`'s `todo` parameter. |
| Active Chief | A Chief row whose state is not `complete`, `archived` or `deleted` (`isActiveChief`). |
| Sweep | The pass that completes absorbed supporting rows (`sweep`, `completeAbsorbed`). |
| `pendingReady` | A flag in `ctx.state` (`src/runtime/context.ts`), set in `server.ts`. The sweep starts on a store reload only after it is set. |
| Need you | A request that asks the owner for an answer. `chief_escalate` records it. |
| Open escalation | A row of `chief_escalations` that records a Need you while its state is `open`. See `## Open escalations`. |
| Active open escalation | An open escalation whose linked thread is not `complete`, `archived` or `deleted`. Only an active open escalation holds work. |

## Baseline (behaviour at base 310043a)

### Panel in `app.tsx` (`TodoEntry`, `ChiefPendingPanel`, the `pending` action)

- `app.slots.threadPanelAction` registers the action `pending`. Its title is "Chief to-do" and its icon is `Crown`.
- `ChiefPendingPanel` calls the `pending` RPC with the thread id. It shows a Refresh button and an error line.
- It shows "Not a Chief thread." when the RPC returns `chief: false`. It shows "Nothing tracked yet." when `items` is empty.
- It lists open items first. It puts done items in a collapsed "Done" section. The section names how many older items the server omitted.
- `TodoEntry` shows a read-only checkbox, the label, the id, the status and the next action. Done items have a strike-through.
- The panel loads on mount, on each realtime signal `pending`, and when the realtime connection returns to `connected`.
  Reason: a signal published while the socket was down is lost.

### RPC and signal in `server.ts`

- `rpcContract.pending` takes `{ threadId }`. It returns `{ chief, items, doneOmitted }`. Each item has `id`, `label`, `status`, `action` and `done` (`todoItemSchema`, `TodoItem`).
- The handler returns `chief: true` only for an active Chief. Other threads get `chief: false` and no items.
- `todoItems()` orders the items as follows:
  1. Open threads that have a next action.
  2. Open threads that have none, newest first.
  3. Open todos of this Chief, then open todos of other Chiefs and unowned todos.
  4. Done threads and closed todos of this Chief, by recency. `MAX_DONE_ITEMS` (50) caps this group. `doneOmitted` counts the rest.
- `pendingSnapshot()` collects `todoItems()` of every active Chief. `publishPending()` serializes it and compares it with `publishedPending`.
  It publishes the realtime channel `pending` only when the text changed. Reason: not stated in the code.
- `publishedPending` lives in memory. A plugin reload clears it, so one extra signal can follow.
- `publishPending()` runs in the store's `onReload` hook and after a sweep that completed at least one row.

### Startup unpin (`unpinPendingTab`)

- `spawnChief` neither reads nor writes thread tabs.
- Right after the plugin sets `pendingReady`, it calls `unpinPendingTab(threadId)` for each active Chief, without awaiting it. Reason: a tab that an earlier version pinned points to an action that no longer exists.
- `unpinPendingTab` reads the tabs and their revision with `ctx.host.extras.tabs.get`. It skips the step when the host has no `extras`. The BB adapter makes the SDK call in `src/host/bb.ts:132`.
- It removes only a `plugin-panel` tab of this plugin with `actionId` `pending`. The other tabs keep their order and content.
- If no such tab exists, it makes no `tabs.update` call.
- It calls `tabs.update` with the revision it read, as `expectedRevision`. Reason: not stated in the code.
- It tries once more on any error, not only a revision conflict. After the second failure it logs a warning. It never throws.

### Sweep gate (`pendingReady`, `sweep`, `completeAbsorbed`)

- The plugin sets `pendingReady` after it registers the RPC handlers and before `reconcile()`.
  Reason (code comment): everything that `pendingSnapshot()` touches is initialised by then.
- The store's `onReload` hook returns at once while `pendingReady` is false. Afterwards it starts `sweep()`, then `publishPending()`.
- The `lifecycle` handler starts `sweep()` on `idle` and `failed` events when `pendingReady` is set.
  This runs before the early returns, because the blocker can be unmanaged, hidden or complete.
- `sweep()` is single-flight. A reload during a sweep queues exactly one more pass.
  `completeAbsorbed()` completes a row only after a fresh `threads.get` shows it live and not busy. A failed read leaves the row alone.

### Unchanged by this spec

- `chief_todos` stores the todos. `chief_roster` accepts `todo` and `includeWaiting`.
- `pendingLines`, `todoLines` and `clipPendingBlock` build the Pending block. `bb chief status` shows the same state.
- `handOver` moves `chief_todos` and undelivered alerts from the superseded Chief to its successor, in one `store.batch`.

## Target (after this change)

### Removed

- The **Chief to-do** thread panel action, the `ChiefPendingPanel` component and `TodoEntry`.
- The `pending` RPC, `todoItemSchema`, `TodoItem`, `todoItems()`, `pendingSnapshot()` and `MAX_DONE_ITEMS`.
- The realtime channel `pending`. `publishPending()` and `publishedPending` go away. No code publishes the channel.
- The tab pin on new Chiefs. `spawnChief` neither reads nor writes thread tabs.
- Reason: the owner decided it. The Pending block is the one work list.

### Added: startup unpin

- When the plugin starts, `unpinPendingTab(threadId)` runs once for each active Chief. It runs where the plugin sets `pendingReady`.
- The plugin does not await it. It never delays the start.
- If the thread has a `plugin-panel` tab of this plugin with `actionId` `pending`, `unpinPendingTab` removes exactly that tab.
  It calls `tabs.update` with `expectedRevision`. The other tabs keep their order and content.
- If the thread has no such tab, `unpinPendingTab` does not call `tabs.update`.
- On a failure it tries one more time. After the second failure it logs a warning. It never throws.
- Reason: tabs that the plugin pinned before the removal would point to an action that no longer exists.

### Contracts that stay

| Contract | Reason |
| --- | --- |
| The Pending block, the `todo #N` lines and the `after:` collapse line of `chief_roster` equal base for the same state, except the Missing-Report lines, the plan-chain rules in `## Missing-Report line` and the open escalation lines in `## Open escalations`. With `includeOthers: true`, the "Other Chiefs' todos" section equals base too. | The roster is now the only work list. |
| The JSON of `bb chief status` equals base for the same state. The text of `bb chief status` equals base for the same state, except the Missing-Report line and the open escalation lines. | The CLI reads the same state. The text output prints the Pending block (`pendingLines`). The JSON output does not. |
| `handOver` moves `chief_todos` and undelivered alerts as at base, and it also moves open escalations. | A successor must keep the open work and the owner's open Need you requests. |
| A Coordinator's roster renders a Children block. Each child entry holds that child's own Pending block. See `coordinator.md`. | A Coordinator owns no managed thread. It reads the work of its children. |
| The Pending block of a plain Chief equals base for the same state, except the open escalation lines. | The Coordinator change must not alter a plain Chief's work list. |
| A plan-chain row renders a Pending line only as `### Plan chains: one owner` states. Its other Pending output equals a219693. | One owner per plan chain gives one line per chain. Reason: four selectors read the chain with different rules. |
| `handOver` refuses to run when the previous or the next Chief is a Coordinator, and writes nothing. | A Coordinator never owns open work, todos or alerts of a superseded Chief. |
| The sweep still runs on a store reload once `pendingReady` is set, and on `idle` and `failed` events. | The sweep completes absorbed rows. It does not depend on the panel. |
| `pendingReady` stays, and gates the sweep only. | The sweep must not run before the plugin initialises its state. |

## Other Chiefs' todos collapse

A Chief reads its own work first. A fresh Chief spent about 3k tokens on the todos of other Chiefs in its first roster. The Pending block therefore shows them as one line.

- A foreign todo is a todo of another live Chief, of an ended Chief, or of no Chief.
- By default the Pending block shows the own todos as at base, with the own `after:` collapse line.
- If foreign todos exist, one line follows the own todos: `- N other-Chief todo(s) (#ids) hidden: not your work. chief_roster includeOthers: true lists them.`
- `N` counts every foreign todo. The id list holds every foreign id in ascending order. It includes waiting todos.
- The block has no second waiting line for foreign todos. It has no "Other Chiefs' todos" header and no `(Chief …)`, `(ended Chief …)` or `(unowned)` todo line.
- If no foreign todo exists, the line does not appear.
- `chief_roster` accepts `includeOthers`. With `includeOthers: true`, the Pending block equals the output before this change, with and without `includeWaiting: true`.
- Each Coordinator child block and the Coordinator's own block collapse the same way. `includeOthers: true` expands all of them.
- The existing caps stay: `clipPendingBlock` still clips the Pending block, and the roster total is still clipped.
- `bb chief status` lists every todo, as at base. Todo add, update and close, the cross-Chief edit warning and the `includeComplete` closed-todo lines do not change.

## Todo after reasons in the decisions file

A Chief's decisions file lists its own open todos that wait on an `after:` condition. See `decisions-file.md`.

- A todo change through `chief_roster` rebuilds the after-section of the caller's decisions file.
- The after-section lines use the Pending block's todo-line format: `- todo #N: text (after: …)`.
- The Pending block does not change. The after-section is a second output of the same todos.
- `handOver` also copies the predecessor's decisions file to the successor. The copied after-section is rebuilt from the successor's own todos on the copy's write.

## Missing-Report line

A managed row can end its turn while idle, without a `chief_report`. The Missing-Report line tells Chief that this happened. It appears in the Pending block of `chief_roster`, so Chief reads it on each roster read until the condition ends.

Two kinds of managed row can get the line:

- A worker row. Its kinds are `worker`, `designer` and `spec-writer`. Each kind can get the line.
- The owner row of a plan chain. See `### Plan chains: one owner`.

### Pending changes relative to base

Base for worker rows is commit 37d959d. Base for plan-chain rows is commit a219693. The contracts above that compare the Pending block with base exclude these changes.

- A worker row gets the line from `nextAction` when `turnMissingReport` is true. See Pending line below.
- A plan-chain row changes relative to a219693 in these seven ways:
  1. An advisor row never repeats the planner line. Only the chain owner renders a line.
  2. A blocked advisor's text moves to the planner's `chief_plan revises` line.
  3. An idle planner, advisor or revision without a Report gets the Missing-Report line, when it is the owner.
  4. A busy delivered revision shows no line.
  5. A blocked revision with an idle original shows one line, on the revision row.
  6. An archived or deleted row is excluded, and the owner table applies to the rows that remain. See Rules.
  7. `chief_consult` refuses while an idle usable advisor has no advice. This is the same rule that Pending uses.
- The `noreport` alert and its retry check change. They are not Pending changes. See Alert below.
- `bb chief status` prints the line in its text output, because the text output prints the same Pending block. Its JSON output does not print it.

### One answer: `turnMissingReport`

`turnMissingReport` in `src/runtime/lifecycle.ts` answers whether the current turn of a managed row still lacks a Report. It returns true when all these conditions hold:

- The row is not a Chief.
- The row has a Chief (`chief_thread_id` is set).
- The row state is `idle`.
- The alert outbox has no `report:<active_cycle>:` key for the row.

A `chief_report` writes a `report:<active_cycle>:` key for a row with a Chief. The key covers `active` reports too. Delivered outbox rows stay, so the answer stays the same on each read. The Missing-Report line, the `noreport` alert and its retry check all use this answer.

### Pending line

- A worker row with `turnMissingReport` true gets a recovery line from `nextAction` (`src/runtime/nextAction.ts`), unless it is a gated row (see Precedence). A gated row gets only the gate route, including a replacement row that inherits its chain's gate. `pendingLines` (`src/runtime/roster.ts`) prints that line in the Pending block.
- The line tells Chief to inspect the thread, then continue it to ask for its `chief_report`, or decide itself.
- The line stays on each read until the row reports or starts a new turn. Reason: The alert notifies Chief once. The Pending block must show open work until the cause ends.
- A worker row with an earlier role-specific line shows that line, not the Missing-Report line. Reason: A role-specific line holds the recovery step for its own role.
- A row that reported shows no Missing-Report line. This covers `ready`, `blocked`, `complete` and an `active` report in the same cycle. Reason: An idle row that reported is not stuck.

### Precedence

`nextAction` checks the routes of a row in this order. The first route that applies wins.

A plan-chain row (a planner, a plan advisor or a revision) takes `planChainAction` first. It skips the steps below.

1. Earlier role-specific lines: a gate line, a chat fix run, a `blocked` row, and a Researcher line.
2. The Missing-Report line, for a worker row when `turnMissingReport` is true.
3. The ready-state routes of the row.

An idle design wave whose latest report is `ready` skips step 2. It keeps the design route in step 3. Reason: `chief_owner_approval` admits that report. The reply and the Pending line must name the same route.

A gated row is a worker or reviewer row that is not `complete` and that has one of these gates:

- A gate that names the row as a target or actor.
- The newest gate of the row's replacement chain (its `replaces_thread_id` links), when that gate has no `plan_thread_id` and at least one target is not `complete`. An unplanned Spec Writer that replaces a gate target is an example. Reason: the replacement continues the gated work.

The gate route takes precedence for every gated row. This holds even where the route emits no line. In Pending, only the gate's display target renders the gate line: the first target that is not `complete`. Reason: one line for each gate. Other gated rows, including replacement rows that inherit a gate, show no line and do not fall through to Missing-Report recovery (step 2). In an alert, every gated row renders the gate line, without the display-target filter.

### Plan chains: one owner

A plan chain has one original planner P. Its plan advisors are the rows whose `plan_thread_id` is P. Its revisions are the planners whose `replaces_thread_id` is P. A chain is one level deep. Chief cannot consult a revision, and cannot revise a revision. An epic advisor's `plan_thread_id` names an epic planner, so an epic advisor is not a plan advisor. See [Epic planner and its advisor](#epic-planner-and-its-advisor).

`owner(row)` in `src/plan/planReview.ts` names one owner for each chain. Every row of a chain gets the same result. `planChainAction` in `src/runtime/nextAction.ts` renders the owner's line. Reason: four readers used different rules, and the advisor row repeated the planner line.

`owner`, `status`, `consultRefusal`, `revisionRefusal` and `reportRefusal` in `src/plan/planReview.ts` read the same attempts and delivered rule. Reason: one rule keeps the four readers in agreement.

#### Terms

| Term | Meaning |
| --- | --- |
| Usable row | A row whose state is not `archived` or `deleted`. |
| Advisor attempt | The oldest usable busy advisor with no advice, else the newest usable `idle` advisor with no advice. |
| Revision attempt | The newest usable revision that is `busy`, `idle` or `blocked` and does not deliver. |
| Delivered revision | The newest usable revision that delivers. A task revision delivers when it has stored plan waves. |

- Live state never changes delivery. Reason: `last_report_state` does not change when a thread goes busy again.
- A failed advisor, or one that `chief_stop` blocked with no advice, is not an attempt. Reason: it cannot report again, so it would hold the chain.

#### Owner table

The first row that matches wins.

| Condition | Kind | Owner |
| --- | --- | --- |
| P missing or not usable | `closed` | none |
| P complete, task, usable delivered revision | `revised` | the delivered revision |
| P complete, task, otherwise | `closed` | none |
| P has no stored result | `planning` | P |
| Review `required`, advisor attempt | `advising` | the advisor attempt |
| Review `required`, no advisor attempt | `consult` | P |
| Review `approved` | `approved` | P |
| Review `changes`, delivered revision | `revised` | the delivered revision |
| Review `changes`, revision attempt | `revising` | the revision attempt |
| Review `changes`, no usable revision | `revise` | P, with the decider |
| Review unset, or unrecognized | `plan` | P |

#### Lines by kind

Only the owner row renders a line in Pending. The lines are:

- `planning`: a blocked P gets the generic blocked line. An idle P without a Report gets the Missing-Report line. Otherwise no line.
- `advising`: an idle advisor without a Report gets the Missing-Report line. Otherwise no line.
- `consult`: the consult-again line for P when the required review has no advisor attempt. A failed, stopped or archived advisor leaves no attempt. Otherwise the planner route of P. A blocked P gets the generic blocked line instead.
- `approved`, `plan`: the planner route of P. This is the next call for P, as at a219693. A blocked P gets the generic blocked line instead.
- `revise`: the `chief_plan revises` line for P. When the decider is blocked, the line starts with the blocked advisor text.
- `revising`: a blocked revision gets the `chief_plan revises` line for P. An idle revision without a Report gets the Missing-Report line. Otherwise no line.
- `revised`: the planner route of the owner, once the owner is not busy: the delivered revision. The route shows also when the owner failed or was stopped. A task revision gets the delegate-waves line.
- `closed`: no line.

#### Rules

- A busy owner shows no line. Reason: Chief waits for a thread that is working.
- A held result comes before recovery. An idle planner or delivered revision with a held result shows its route line, not the Missing-Report line. Reason: the held line names the next call.
- An advisor row shows a line only as the `advising` owner. Reason: the advisor row would otherwise repeat the planner line.
- A blocked advisor's text appears only in the planner's `chief_plan revises` line. Reason: the planner revises the plan.
- In an alert, a chain row that is not the owner renders the owner's line. Reason: an advisor's ready alert still names the planner's next call.
- A delivered revision keeps the chain when it goes busy or idle again. Reason: the delivered result stands until Chief completes it.
- A failed owner shows no line, except a delivered revision, which keeps its held route. Reason: a delivered result still needs its completion call, and a failed row cannot act.
- An archived or deleted row is excluded. The owner table applies to the rows that remain. An older usable advisor or revision can then own the chain. A completed task stays closed. Reason: Chief cannot act on a removed thread.
- The planner row, not the advisor row, owns the approved or changes outcome. See [planner owns the plan outcome](../decisions/2026-11-25-planner-owns-plan-outcome.md).

#### Consult and revision refusals

- `chief_consult` refuses while the advisor attempt is busy or idle. For an idle attempt, the refusal names `chief_continue` for that advisor, which asks for its `chief_report`. Reason: one usable advisor holds the review, so a second consult would duplicate it.
- `chief_report` refuses a guarded planner report while the advisor attempt exists. A guarded report is a planner's ready report that carries a plan. Reason: a replacement plan or epic report would drop the advisor's gate and overwrite the reviewed result.
- `chief_plan revises` refuses while a usable delivered revision exists, in any live state. Reason: the delivered result stands until Chief completes it.
- After the delivered revision is archived or deleted, the owner table applies to the remaining rows. A completed task stays closed and refused. Reason: the removed revision no longer holds the result.
- `chief_plan revises` still admits a new revision over an idle or blocked undelivered attempt. The new revision supersedes it, as at a219693. Reason: an undelivered attempt holds no result, so superseding it loses none. A busy attempt still refuses.

### Worker advisor

`chief_consult` with `workerThreadId: W` starts a read-only advisor that diagnoses worker W. The advice is optional. Reason: Chief decides when to consult.

- `chief_consult` with `workerThreadId` targets a managed worker of any kind (worker, designer or spec-writer) that this Chief controls. The row must not be busy, complete, deleted or archived. Reason: the advisor's brief assumes the worker is idle.
- One open advisor per worker follows the attempt rule of plan advisors: busy, or idle without advice. A second consult is refused and names that advisor. For a busy advisor, the refusal says to wait for it or `chief_stop` it. For an idle advisor without advice, it says `chief_continue` asks for its `chief_report`, or `chief_stop` it. Reason: a second advisor would duplicate the diagnosis.
- A worker advisor is not a plan-chain row. It never changes `plan_review`, and it needs no verdict. Reason: its report is advice only.
- The advisor runs in the worker's own environment, and its thread is read-only. Reason: the advisor sees the worker's uncommitted and unpushed state.
- The ready Next line names the replacement call for W, with the advisor's report path. A report without a path gives the advisor's inspect command instead. Reason: Chief passes the advice to the replacement worker in context.
- The advisor never gates `chief_delegate (replaces: W)` or `chief_complete`. Reason: the advice is optional.
- Code: `startWorkerConsult` in `src/runtime/delegation.ts`, `advisors` in `src/plan/planReview.ts` (attempt rule), the advisor line in `src/runtime/nextAction.ts`, and `rerouteSteps` in `src/runtime/roster.ts`.

### Epic planner and its advisor

An epic planner has `plan_mode` `epic`. No plan chain owns it. Its line comes from `planChainAction` in `src/runtime/nextAction.ts`. The first matching check gives the line:

| Order | Condition | Line |
| --- | --- | --- |
| 1 | `active` or `blocked`, `waitingOnUser` | Owner-wait route (`waitingLine`). The planner waits for the user's answer. |
| 2 | `ready` | The user approved epic.md. Create the epic issues with `chief_epic`, then complete the planner. |
| 3 | `plan_review` `requested` | epic.md is complete. Start the one advisor review: `chief_consult` with `planThreadId`. |
| 4 | `plan_review` `required` | Wait for the advisor's report, then relay it with `chief_continue`. |
| 5 | None of the above | Generic fallback: the generic line of `nextAction`. No epic line applies. |

- Checks 3 and 4 do not require `active`. A `blocked` epic without `waitingOnUser` gets the consult or wait line when its `plan_review` matches. Reason: the review state, not the planner state, decides the epic's next step.
- Checks 1 and 2 never match together, because each needs a different state. Reason: `ready` never waits on the owner.

An epic advisor is the advisor row whose `plan_thread_id` names an epic planner. Reason: the row reviews epic.md, not a plan.

- `owner` in `src/plan/planReview.ts` gives an epic advisor no owner line. Reason: no plan chain holds it. `reviewsEpic` tells it apart.
- When the advisor is `ready` or `blocked`, its line tells Chief to relay its report: `chief_continue` with the planner id and the report path. Reason: the planner corrects epic.md.
- An epic advisor gets no Missing-Report line. Reason: its `nextAction` returns only the relay line. The `noreport` alert still applies to it.
- The roster row reads `reviews epic: <planner id>`. Its idle text tells Chief to relay the findings with `chief_continue`, or to escalate. Reason: an epic gets one advisor round, so no new consult starts.

### Planner waiting on the user

`waitingLine` in `src/runtime/nextAction.ts` gives the line of a planner with `waiting_on_user` set to 1. It applies only to a planner row. Its file is `epic.md` for an epic, else `facts.md`.

- An `active` planner gets a line with its thread link. The line says the discussion waits on the user in that thread. It names no timeout. Reason: the planner asks the user in its own thread.
- A `blocked` planner gets the `chief_escalate` route. The route names the round in the file that its blocker names, and asks the user to answer in the planner thread. Reason: the code says the questions could not be asked in the planner's thread.
- A planner that is not waiting on the user gets no waiting line.
- A row with `waiting_on_user` set to 1 is skipped by the stall check in `src/runtime/lifecycle.ts`. Reason: not stated in the code.

### Planner Decision lines

`decisionLines` in `src/runtime/roster.ts` shows a row's `Decision:` lines in the roster.

- It shows at most 8 `Decision:` lines (`MAX_DECISIONS`). Each line is clipped at 300 characters (`MAX_DECISION_LENGTH`).
- When it cuts a line or drops a line past the bound, it adds `Decisions cut: read every Decision line in full in <report path>`. Without a report path, it names `chief_inspect`. Reason: the roster budget never cuts a Decision line silently.

### Alert

The alert is separate from Pending. It reaches Chief once per turn.

- The `idle` event sends the `noreport:<cycle>` alert when `turnMissingReport` is true. Reason: The check needs the saved state, not the earlier state.
- The alert applies to every managed row with a Chief, including planners, advisors and revisions. Reason: Parent notifications are `stuck`, so BB does not report a turn that ends without a `chief_report`.
- `stillDue` in `src/runtime/alerts.ts` keeps a `noreport` retry due only while `turnMissingReport` is true for the same cycle. Reason: A retry must stop when its cause ends.
- The retry check changed from base. At base it checked only the `idle` state. Now it also stops when the row reports in the same cycle.
- Each cycle gets at most one `noreport` alert, because the outbox key dedupes it. Reading `chief_roster` sends no alert. Reason: The alert belongs to the end of a turn, not to a read.
- The alert and Pending differ in scope. Every managed row with a Chief can get the alert. A worker row gets the Pending line. A plan-chain row gets both the alert and, as chain owner, the Pending line.

## Open escalations

An open escalation records a Need you that waits on the owner. It holds the work that depends on the answer until Chief records the owner's explicit answer.

### Storage

**Code:** `src/db/migrations.ts` (`chief_escalations`), `src/runtime/escalations.ts` (`createEscalations`).

- Calling `chief_escalate` creates one row in `chief_escalations` with state `open`.
- The row stores these columns: `project_id`, `chief_thread_id`, `thread_id`, `request_hash`, `request`, `planner_waiting`, `state`, `answer`, `created_at` and `resolved_at`.
- `thread_id` is null when the call names no thread. `request_hash` holds the first 12 hex characters of the SHA-1 hash of `request`.
- A repeat call with the same `chief_thread_id`, `thread_id` and `request_hash` reuses the open row and its `#id`. It creates no duplicate row.
- Reason: Chief needs durable, server-tracked state. An escalation cannot then be forgotten across turns or compactions.

### Summary

**Code:** `src/runtime/escalations.ts` (`escalationSummary`).

- When the request has a `Decide:` line, with or without bold markers, `escalationSummary` returns its text.
- When that line has no text, it returns the next non-empty line.
- Without a `Decide:` line, it returns the first non-empty line of the request.
- It never returns the `Recommend` section. It collapses runs of whitespace. It clips the result to the caller's limit.
- Reason: the summary shows the decision question. It never repeats Chief's own recommendation, so Chief cannot take that recommendation for the owner's decision.

### Active filter

**Code:** `src/runtime/escalations.ts` (`isActiveEscalation`, `openEscalationsForChief`, `openEscalationsForThread`, `openEscalationsForGate`, `openEscalationsForProject`).

- An open escalation is active when its linked thread is not `complete`, `archived` or `deleted`.
- An open escalation without a linked thread is active while its state is `open`.
- Only active open escalations count as holds. The Pending block, `bb chief status`, `nextAction` and alerts read only these.
- Reason: archiving or deleting a thread must not leave a permanent hold.

### Pending block and `bb chief status`

**Code:** `src/runtime/roster.ts` (`pendingLines`, `pendingBlock`, `rosterRowLines`), `src/runtime/cli.ts` (`status`).

- Active open escalations appear at the top of `Pending:`, before threads and todos.
- An escalation whose thread row is not rendered gets a standalone line. The line names the `#id`, the time it opened, its summary and the `chief_roster` call that resolves it.
- An escalated thread row gets a `waiting on owner:` line. The line names each of its escalations by `#id` and summary, clipped to 100 characters.
- Escalated thread rows come before other pending thread rows.
- `bb chief status` lists the standalone lines of its scope. Its scope is one Chief, or else the project.
- Without active open escalations, the output of `chief_roster` and `bb chief status` does not change.
- Reason: `clipPendingBlock` never drops an open escalation before normal rows or todos.

### Next-action hold

**Code:** `src/runtime/nextAction.ts` (`nextAction`, `planChainAction`), `src/runtime/escalations.ts` (`escalationHoldLine`).

- A non-terminal thread with an active open escalation gets the hold line from `nextAction`.
- The hold line replaces the next call. It names the `#id` values, the time of the oldest escalation and the summary of the first.
- The hold line says that child events, alerts and silence are not the owner's answer. It says Chief never acts on `Recommend` without an owner answer. It names the `chief_roster` call that resolves the escalation.
- A review gate holds when an active open escalation names one of its targets or actors. In Pending, only the gate's display target shows the hold line. In an alert, every gated row shows it.
- A row of a plan chain shows the hold line when its chain owner has an active open escalation.
- Reason: alerts and Pending must never tell Chief to advance work that waits on an unanswered Need you.

### Lifecycle alert banner

**Code:** `src/runtime/alerts.ts` (`insertAlert`), `src/runtime/escalations.ts` (`escalationAlertBanner`).

- `insertAlert` adds a banner to each `Chief lifecycle alert` whose target Chief has active open escalations.
- The banner lists at most 3 escalations. It clips each summary to 100 characters. It adds `(+N more)` when more escalations exist. It stays at most 450 characters.
- The banner says the alert is not the owner's answer. It says Chief never acts on `Recommend` without an explicit owner reply.
- The banner stands above the alert message. The body stays within `MAX_ALERT_LENGTH`. The `[alert <id>]` marker stays at the end, unclipped.
- Without active open escalations, the alert body does not change.
- Reason: a child event, on another thread or on the escalated thread, must never look like owner approval.

### Advancing-action guards

**Code:** `src/runtime/escalations.ts` (`assertNoOpenEscalation`), `src/runtime/delegation.ts` (`startWorker`, `continueThread`, `startPlan`), `src/runtime/completion.ts` (`markComplete`), `src/tools/review.ts`, `src/tools/forgeInit.ts`, `src/tools/epic.ts`.

- The guard refuses an advancing call when its target thread has an active open escalation.
- When the target thread belongs to a review gate, the guard also checks the gate's targets and actors.
- The guarded calls are `chief_delegate` (with `replaces` or `planThreadId`), `chief_continue`, `chief_complete`, `chief_review` (with `workerThreadId`), `chief_plan` (with `revises`), `chief_forge_init` (with `planThreadId`) and `chief_epic` (with `planThreadId`).
- The refusal names the open escalation `#id` and its summary. It names the `chief_roster` call that resolves it after an explicit owner answer.
- Calls on unrelated threads continue. `chief_inspect`, `chief_stop`, `chief_roster`, `chief_escalate` and `chief_sync` are never refused.
- Reason: independent work must go on. Read and safety tools must stay usable while a Need you is open.

### Resolution

**Code:** `src/tools/roster.ts` (`chief_roster`), `src/runtime/escalations.ts` (`resolveEscalation`, `resolvePlannerWaitingEscalations`), `src/report/reportIntake.ts`.

- An open escalation stays open through child events and silence. Child events include reports, stalls, failures and alerts from other threads.
- Chief resolves an open escalation with `chief_roster` and `decision: { escalationId, text }`. It does so after the owner answers explicitly, in chat or through `Owner's decision (relayed by Coordinator):`.
- `decisions-file.md` (DEC-8) defines that call, its checks and its decision entry.
- A `decision` without `escalationId` resolves nothing. Reason: sequencing agreements and unrelated decisions must not close an open Need you.
- One exception applies. An escalation opened while its planner had `waiting_on_user` set to 1 has `planner_waiting = 1`. When that planner's `chief_report` clears `waiting_on_user` (1 to 0) without `waitingOnUser`, the escalation resolves in the same `store.batch`. Its answer reads `Owner answered in planner thread.`
- An escalation with `planner_waiting = 0` never resolves on any report.
- Reason: the owner answers in the planner thread, and the planner resumes after that answer.

### Hand-over

**Code:** `src/runtime/chiefs.ts` (`handOver`).

- `handOver` moves each open escalation of the superseded Chief to its successor.
- The move runs in the same `store.batch` as the moves of rows, todos and undelivered alerts.
- Resolved escalations stay with the superseded Chief.
- Reason: a replacement Chief must not lose the owner's pending decisions.

## Entry points

| Item | Code |
| --- | --- |
| Roster Pending block | `src/runtime/roster.ts`: `pendingBlock`, `pendingLines`, `todoLines`, `clipPendingBlock` |
| Planner waiting line and Decision lines | `src/runtime/nextAction.ts`: `waitingLine`. `src/runtime/roster.ts`: `decisionLines` |
| Missing-Report line | `src/runtime/lifecycle.ts`: `turnMissingReport`. `src/runtime/nextAction.ts`: `nextAction`, `missingReportLine`, `planChainAction`. `src/runtime/alerts.ts`: `stillDue` |
| Plan chain owner | `src/plan/planReview.ts`: `owner`, `status`, `advisors`, `revisions`, `consultRefusal`, `revisionRefusal`, `reportRefusal`. `src/runtime/delegation.ts`: `startPlanConsult` |
| Epic planner and advisor | `src/runtime/nextAction.ts`: `planChainAction` (the epic branch and the epic advisor relay line). `src/plan/planReview.ts`: `reviewsEpic` |
| Decisions after-section | `src/runtime/decisions.ts`: `writeDecisions`. `src/tools/roster.ts` calls it for a todo-only change. |
| Todo storage | `src/runtime/core.ts`: `chief_todos`, `todosForProject`, `closedTodosForProject` |
| Chief to another Chief | `src/runtime/chiefs.ts`: `handOver` |
| Startup unpin | `src/runtime/chiefs.ts`: `unpinPendingTab`. `server.ts`: where `pendingReady` is set |
| Open escalations | `src/runtime/escalations.ts`: `createEscalations`, `escalationSummary`, `assertNoOpenEscalation`. `src/tools/escalate.ts`: `chief_escalate`. `src/tools/roster.ts`: `decision.escalationId`. `src/runtime/alerts.ts`: `insertAlert` banner |
