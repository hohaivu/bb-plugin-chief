# Architect

## Purpose

The Architect domain lets Chief start a read-only Architect thread for one question. The Architect gathers neutral facts through helper threads. Then it picks one outcome: a Design, or an Answer.

- A **Design** needs the user's approval. The Architect writes `design.md`, holds a design discussion with the user, and reports a design the user approved. Chief then binds the design to a planner with `chief_plan`.
- An **Answer** goes to Chief only. Chief relays it to the user.
- An **epic** is a mode of the same Architect. It writes `epic.md`, which holds the slices of one large feature. After the owner approves it, `chief_epic` creates the GitHub issues.

The Architect reports through `chief_report`.

## Domain Terms

- **Architect**: a managed thread with role `architect`. It reads code and writes no code.
- **Question**: the text of the `question` param: the issue or the user's request in full. With no separate ticket, the question is the ticket.
- **Outcome**: the result of a non-epic Architect. It is either a Design or an Answer.
- **Design**: the outcome that writes `design.md` and needs the user's approval.
- **Answer**: the outcome that reports facts and a recommendation to Chief only.
- **Stage**: one step of the Architect's brief. Stage 1 writes neutral questions. Stage 2 gathers facts from helpers. Stage 3 is the design discussion (Design) or the epic writing (epic mode).
- **Design discussion**: the Stage 3 loop of a Design. The Architect asks the user questions in its own thread with AskUserQuestion.
- **Epic mode**: an Architect started with `mode: "epic"`. Its stored column `architect_mode` is `epic`. Its title starts with `Epic · `.
- **epic.md**: the epic record in the Architect's storage. It follows the template in `src/prompts/epic-rules.md`.
- **Epic rules**: the text of `src/prompts/epic-rules.md`. The server reads it when the brief is built.
- **Waiting marker**: the stored flag `waiting_on_user`. It is 1 while an Architect waits for the user's answers.
- **Approved design**: the `design.md` and the fact report of a ready Design. `chief_plan` binds them as write-once snapshots.
- **Advisor review**: one read-only review by an advisor thread. An epic gets exactly one advisor review.
- **Helper thread**: a plain BB thread that an Architect spawns for one part of its question. It has no managed row and no `chief_*` tools.
- **Architect pick**: the `architect` row of Chief models by machine, for one host. An Architect and its helper threads run on that model.
- **Research call**: one `chief_architect` call. Each call writes one `chief_research_calls` row. The table keeps its old name.
- **Lifecycle alert**: the Chief alert that `chief_report` creates. `report-intake.md` defines it.
- **Stall alert**: the generic alert from the supervisor loop in `src/runtime/lifecycle.ts`. It uses `stallThresholdMs`.

## Ownership and Entry Points

| Entry point | File | Role |
| --- | --- | --- |
| `chief_architect` | `src/tools/architect.ts` | Registers the tool, its params and its description. |
| `createArchitect`, `architect` | `src/architect/architect.ts` | Check the caller, check epic rules, write the research call row. |
| `startArchitect` | `src/architect/architect.ts` | Check the model, cooldown, quota and checkout, then spawn the Architect. |
| `architectBrief` | `src/architect/architect.ts` | Build the Architect's prompt from `src/prompts/architect/contract.md`. Its default-model text comes in unless the execution is pinned. Epic mode appends `architect/epic-mode.md` and the epic rules. |
| `loadEpicRules` | `src/architect/architect.ts` | Read `epic-rules.md` at call time, through `readPrompt`: `dist/prompts/` first, then `src/prompts/`. |
| `architectNextLine` | `src/architect/architect.ts` | Give the Next line of an Architect's alert and roster row. |
| `parseEpic` | `src/architect/epic.ts` | Parse `epic.md` into slices. Return the errors when it fails. |
| `isEpicArchitect` | `src/architect/epic.ts` | Tell whether a row is an epic Architect. |
| `chief_epic` | `src/tools/epic.ts` | Create the GitHub epic issues from the approved snapshot. |
| `epicScript` | `src/forge/forge.ts` | Build the `gh` script that creates the epic issues. |
| `nextAction` | `src/runtime/nextAction.ts` | Choose the Next line of each alert and roster row. It calls `architectNextLine` first for an Architect. |
| `checkReport` | `src/report/reportIntake.ts` | Check `waitingOnUser` and `epicReview`, and gate an epic's ready report. |
| `startPlan` | `src/runtime/delegation.ts` | Bind a ready Design to a planner with `architectThreadId`. |
| `startEpicConsult` | `src/runtime/delegation.ts` | Start the one advisor review of an epic. |
| `bindDesign` | `src/runtime/delegation.ts` | Creates missing snapshots or reuses existing ones for a new `chief_plan` binding. |
| `approvedDesign` | `src/runtime/delegation.ts` | Reads the exact bound snapshot pair for revision and `chief_forge_init`. It never creates snapshots or reads live `design.md`. |
| `reserveReport`, `syncLive` | `src/db/threadStore.ts` | Store `waiting_on_user` with each report and with each live state. |
| `modelConfiguration`, `setRoleModel` | `src/runtime/host.ts` | Read and write the Architect pick. |
| `researchChiefInstructions`, `bb.agents.configure` | `src/runtime/host.ts` | Give Chief the Architect tools and their instruction. |
| `chief_models_v9`, `chief_models_v11` | `src/db/migrations.ts` | Store the role of the Architect pick. |

## Flows and States

### Start an Architect

1. Chief calls `chief_architect` with `question`, optionally `branch`, and optionally `mode: "epic"`.
2. `createArchitect` checks the caller and the research switch.
3. In epic mode, `createArchitect` refuses when `epic-rules.md` cannot be read. The refusal names `dist/prompts/epic-rules.md` and `src/prompts/epic-rules.md`.
4. `startArchitect` reads Chief's environment and the host of that environment.
5. `managedSpawn.prepare` resolves the Architect's execution: the usable pick, else the BB default.
6. `startArchitect` refuses when the target model cools down or the preflight check blocks it.
7. `startArchitect` refuses when there is no `branch` and no reusable environment.
8. Without a `branch`, `freshenCheckout` fast-forwards Chief's checkout once.
9. `managedSpawn.launch` starts the Architect and writes its managed row, with `architect_mode` set in epic mode.
10. The tool returns the Architect thread id at once.

### Caller check

The first failing check decides the refusal.

| Caller | Outcome |
| --- | --- |
| Active registered Chief, research on | Allowed. |
| Finished Chief (state `complete`, `archived` or `deleted`) | Refused: `chief_architect is available only to an active Chief.` |
| Planner, Architect, worker, reviewer, advisor or unmanaged thread | Refused with the same text. |
| Research switched off (`researchEnabled` is off) | Refused: the research switch is off. |
| Epic mode, epic rules unreadable | Refused, and the message names the missing file. |

### Architect model

- A usable Architect pick sets the execution. The Architect runs on that model, and its helper command carries the same `--provider` and `--model`.
- With no pick, or an unusable pick, the execution is empty. The Architect runs on the BB default.
- Chief's own model is not read at runtime.

### Environment

| Call | Environment | Freshen |
| --- | --- | --- |
| No `branch` | Reuses Chief's environment. | Once, after every refusal check. |
| With `branch` | A fresh worktree on the branch (`worktreeEnvironment`). | No. |
| No `branch` and no reusable environment | Refused before any spawn. | No. |

### Architect work

The Architect follows its brief in stages:

1. Stage 1, Context: it reads the question and writes neutral questions about how the code works today. A question never names the goal or the proposed change. The user does not see these questions.
2. Stage 2, Research: it groups the questions into vertical slices and starts one helper per slice, from 1 to 6 helpers. It does not answer a question itself before the helpers report.
3. Stage 3: the outcome. The Architect decides whether the question needs an approved Design or only an Answer. Epic mode replaces this stage with the epic flow.

Stage 2 steps:

1. Give each helper a prompt with only the read-only rule, its questions, the fact format and the facts-only rule. Each helper prompt never holds the question, its title or the goal.
2. Work on the rest while the helpers run.
3. Wait for each helper with `bb thread wait <id> --status idle --timeout 540s`. Read its answer with `bb thread output <id>`.
4. Stop a helper that failed or is still not idle after a second wait. List it as a failure.
5. Check every fact the result relies on against the code. Mark or drop facts the evidence does not support.
6. Stop every helper still running, then report.

The Architect never polls with sleep loops.

### Design outcome

1. The Architect writes `$BB_THREAD_STORAGE/design.md`. The file has the sections Current state, Desired end state, Patterns to follow, Resolved decisions and Open questions.
2. Before its first AskUserQuestion call, it reports `active` with `waitingOnUser: true`. It reports this again only after it leaves the wait.
3. It asks the open questions in rounds of at most 4 questions per call. After each round, it rewrites design.md.
4. When the user rejects the direction, it reports `active` without the flag. Then it returns to stage 1 in the same thread.
5. It reports ready only after the user approves the design. Approval is the only exit.
6. When AskUserQuestion is missing, or a call fails, times out or is dismissed, it writes the open round into design.md. Then it reports `blocked` with `waitingOnUser: true`.

AskUserQuestion comes from Claude Code natively. Elsewhere, bb's builtin ask-user-question plugin provides it, and its card times out by the user's setting (default 30 minutes). The native Claude Code timeout in bb is unconfirmed.

### Answer outcome

The Architect reports ready with the answer and its recommendation. Chief relays both to the user. No design discussion runs.

### Epic flow

An epic Architect replaces stage 3 and the Answer outcome. It follows this sequence:

1. The Architect writes `$BB_THREAD_STORAGE/epic.md` from the template in the epic rules. The template holds Summary, Decisions, Slices and Open questions. Each slice has an id `S<n>`, a title, a `Demo:` line and a `Blocked by` line.
2. When epic.md is complete, the Architect reports `active` with `epicReview: true`. Its result names the absolute epic.md path.
3. Intake sets `plan_review` to `requested`.
4. Chief calls `chief_consult` with `architectThreadId`. See [Epic advisor review](#epic-advisor-review).
5. The advisor reports. Chief relays the report to the Architect with `chief_continue`.
6. The Architect corrects epic.md. It asks the user to approve epic.md, and it shows the findings and the corrections.
7. After the user approves, the Architect reports `ready`.
8. Chief calls `chief_epic` with `architectThreadId`. See [chief_epic](#chief_epic).
9. Chief gives the user the epic link and completes the Architect.

The epic rules set the content of the slices. They require vertical thin slices, end to end, each with a Demo checkpoint. The rules also forbid implementation.

### Epic advisor review

- `chief_consult` with `architectThreadId` starts the one advisor review of an epic. It needs `plan_review` `requested`. Reason: one review per epic.
- The consult writes the write-once snapshot `epic-review-r<seq>.md` from the live epic.md. `<seq>` is the stored `report_seq` of the Architect at consult time. It may be later than the `active` report with `epicReview`, because a progress report increments `report_seq` and keeps `plan_review` `requested`. Reason: the file name records the stored sequence at consult, not the report that asked for review.
- `chief_epic` names its snapshot `epic-approved-r<seq>.md` with the ready-report sequence. The review snapshot and the approved snapshot are different files, and the review snapshot never feeds `chief_epic`.
- The advisor reads that snapshot. Its brief holds the epic checklist and the snapshot path.
- The advisor thread links to the Architect as `plan_thread_id`. The server sets `plan_review` to `required`.
- The advisor's verdict sets `plan_review` to `approved` or `changes`. A second review is refused.

### Next line

`architectNextLine` gives the Next line by state:

| Architect state | Next line |
| --- | --- |
| `active`, waiting, Design | Tell the user once that the discussion waits in the Architect thread. Do not poll or stop it. |
| `blocked`, waiting, Design | Read the round in design.md, escalate it with `chief_escalate`, and write it under Need you. The user answers in the Architect thread. |
| Epic, `plan_review` `requested`, not ready and no owner wait | Start the one advisor review: `chief_consult` with `architectThreadId`. |
| Epic, `plan_review` `required`, not ready and no owner wait | Wait for the advisor's report, then relay it with `chief_continue`. |
| `ready`, epic | The user approved epic.md. Create the issues with `chief_epic`, then complete the Architect. |
| `ready`, Design (the result has a `Design:` line) | Plan it with `chief_plan` and `architectThreadId`, or delegate it with `chief_delegate` and the `Design:` path. |
| `ready`, Answer | Relay the answer and the recommendation to the user, then complete the Architect. |

- A light Architect keeps the generic Next lines. A blocked Architect without `waiting_on_user` also keeps them, unless it is an epic with `plan_review` `requested` or `required`. Reason: only a design discussion or an epic review has its own line.
- nextAction keys the Design outcome on a line that starts with `Design:` in the ready result. Reason: nextAction is synchronous and cannot read a file.

### Report

- Every ready report starts with the line `Helpers: <n>`. `Helpers: 0` means it gathered no helper facts.
- A Design's ready result has a second line `Design: <absolute design.md path>`, then the fact report.
- An Answer's ready result holds the answer, the fact report and the recommendation. It has no `Design:` line.
- An epic's ready result has a second line `Epic: <absolute epic.md path>`, then the fact report.
- The fact report has a `## Facts` section (each fact with its file:line evidence) and an `## Unconfirmed` section.
- Failed or stopped helpers are named. A question with no fact makes the result partial.
- When nothing usable comes back, the Architect reports blocked. It names the cause as the blocker.
- A Design Architect that waits on the user reports blocked with `waitingOnUser: true`. Its blocker names the design.md path and the open round.

### Supervision

- An Architect is supervised like every other managed thread: the stall alert, `chief_stop` and `chief_continue`.
- A waiting Architect with state `active` and `waiting_on_user` 1 is skipped by the stall loop. Its discussion has no timeout.
- Its report arrives as a lifecycle alert.
- A ready epic Architect is not completed by the sweep. Reason: Chief completes it after `chief_epic` creates the issues.

## Contracts

### Chief-only tool

- `chief_architect` is Chief-only. Reason: Chief decides when an Architect runs. A planner uses its own helper threads.
- `question` is 1 to 4,000 characters after trimming. Reason: not stated in the code.
- The tool takes no design flag. The Architect decides the outcome. Reason: Chief does not know the outcome before the facts are gathered.
- `branch` is optional, 1 to 300 characters, and only Chief may pass it. Reason: an Architect already reads its own worktree.
- `mode` is optional. Its only value is `epic`. Reason: epic is the only mode that Chief chooses.
- Every call writes one `chief_research_calls` row. `mode` holds `epic` in epic mode, else null. `outcome` is `spawned` or `error`. Reason: the roster counts research calls.
- Every refusal happens before any thread exists. Reason: a refused call leaves Chief's checkout as it was.
- The reply names the Architect thread and its title, then says `Do not poll: end your turn.` The launch reply asks for no announcement. Reason: the report arrives as a lifecycle alert.
- The title is `Architect · <question clipped to 60 characters>`. In epic mode the title is `Epic · <question clipped to 60 characters>`.

### Architect start

- The spawn goes through `managedSpawn.prepare` with role `architect`. Reason: the Architect uses the same model path as a worker.
- A target that cools down refuses the call before any spawn. Reason: a spawn on a cooling model would fail.
- A provider with status `not_installed` refuses the call. The message names the provider and asks for another pick. Reason: a provider that is not installed cannot run.
- A usage window at 100% does not refuse the call. The Architect starts, and BB logs a warning that names the window and the percent. Reason: the usage reading describes one account, and the owner may have switched the default account.
- An `unauthenticated` or `expired` status does not refuse the call. BB logs a warning and the Architect starts. Reason: a pooled or proxied host can still serve the provider.
- A refused call does not freshen Chief's checkout. Reason: a refusal leaves the checkout as it was.

### Architect rows

- A Design Architect stores its outcome in its result, not in a column. The ready result holds a `Design:` line. Reason: the rule keeps the schema small.
- A design-bound planner row stores the Architect ID in `research_thread_id` and the ready-report sequence in `research_report_seq`. A `revises` planner copies both. See Design hand-off.
- `waiting_on_user` is 1 only after an Architect reports `waitingOnUser`. Every later report stores 0, and a `failed` live state stores 0. Reason: a rejection restart returns to stall supervision because its report has no flag.
- `waitingOnUser` is refused for other roles and for states other than `active` and `blocked`. Reason: the marker only describes a design discussion.
- An Architect reports ready only after the user approves its Design or its epic. Reason: the approved output gates planning and issue creation.
- A waiting Architect gets no stall alert and no hard stall alert, and it records no failure. Reason: the user answers on the user's own time, and the discussion has no timeout.
- When a Design Architect blocks with `waitingOnUser`, Chief escalates the round named in its blocker. The user answers in the Architect thread. Reason: the Architect does not get `chief_escalate`, and the thread that asks must receive the answer.
- An Architect never proceeds on its own judgment, and never treats silence as approval. Reason: a design or an epic needs the user's explicit approval.

### Epic rows and intake

- `epicReview` is allowed only on an epic Architect's `active` report. Other reports refuse it. Reason: only an epic has an advisor review.
- Intake refuses a ready report from an epic Architect until `plan_review` is `approved` or `changes`. Reason: the advisor review must finish first.
- Intake refuses a ready report from an epic Architect while epic.md fails `parseEpic`. The refusal lists each parser error on its own line. Reason: chief_epic reads only a valid epic.
- `plan_review` moves from `requested` to `required` on consult, and from `required` to `approved` or `changes` on the advisor's verdict. Reason: one state machine serves plans and epics.
- An epic gets one advisor review. A second `chief_consult` on the same epic is refused. Reason: the owner chose one second opinion. The code has no review loop.

### chief_epic

- `chief_epic` is Chief-only and needs the ready report of an epic Architect. Reason: the approved epic.md is the only input.
- `chief_epic` refuses a project whose origin is not GitHub. The approved epic.md stays the record in that case. Reason: the script uses `gh` only.
- `chief_epic` writes the write-once snapshot `epic-approved-r<seq>.md`, where `<seq>` is the ready-report sequence, and parses only that snapshot. Reason: a later edit of the live epic.md does not change what the script creates.
- `epicScript` creates one epic issue and one sub-issue per slice. The titles are `Epic: <title>` and `<epic title> — S<n>: <slice title>`.
- Each issue is reused by its exact title. A rerun creates no duplicate issue. Reason: a failed run can be run again.
- Each sub-issue link and each `blocked_by` link tolerates an error for a link that exists. Reason: a rerun repeats links that exist already.
- The script ends with the line `CHIEF_EPIC <epic url>`. The result names that link.
- Shell values pass `quote()`. Forge text passes `sanitizeForge`. Reason: the script runs in a shell.
- Script runs are serialized with forge init runs. Reason: both change the same repository.
- When the script fails, `chief_epic` returns the full script for Chief to run. It never claims success without the `CHIEF_EPIC` line. Reason: the owner must see a confirmed result.
- `chief_epic` stores no link between a slice and the epic. Reason: the GitHub issues hold the links.

### Epic rules file

- The epic rules live in `src/prompts/epic-rules.md`. The build copies the `src/prompts/` folder to `dist/prompts/`. Reason: the rules are text the owner reads and edits.
- `loadEpicRules` reads the file at call time. It tries `dist/prompts/` first, then `src/prompts/`. Reason: the bundle and a source checkout both find the file.
- Epic mode appends the file text to the brief, after the epic arm. Reason: the Architect needs the rules at its launch.
- A missing file refuses epic mode. The refusal names `dist/prompts/epic-rules.md` and `src/prompts/epic-rules.md`. Reason: an epic without its rules would drop the template and the checks.
- `epic-rules.md` is an optional file: the plugin loads without it. The read rules are in [tool-call-stability.md](tool-call-stability.md#prompt-file-loading).

### Architect prompt files

- `architect/contract.md`, `architect/default-model.md` and `architect/epic-mode.md` are required files. The plugin does not load when one is missing. Reason: an Architect without its working contract cannot start.
- `architectBrief` fills `contract.md` on each call, and `epic-mode.md` only in epic mode. Reason: code picks the text by mode and pin.

### parseEpic

`parseEpic` refuses an epic.md that breaks any of these rules:

- The epic has at least one slice.
- Each slice id is unique and has the form `S<n>`.
- Each slice has a `Demo:` line.
- Each `Blocked by` id names a known slice. `none` means no blocker.
- The blockers form no cycle.

Reason: each rule stops a broken epic from reaching GitHub.

### Tool exposure

- `chief_architect` and `chief_epic` are offered to Chief only when research is enabled. Reason: Chief starts an Architect only when research is on.
- Coordinators refuse `chief_architect` and `chief_epic`. Reason: a coordinator does not start research.
- A planner and an Architect get no Architect instruction line. Reason: the Architect's brief covers its own work.
- Chief's instruction says to start an epic with `chief_architect` and `mode: "epic"`.

### Settings

- The research settings hold one field, `enabled`. A patch with other keys is refused by the strict schema. Reason: the cap and timeouts belonged to the workflow path.
- The settings key `researchEnabled` keeps its name. Its label in the settings is "Architect". Reason: the stored key is in use.
- The RPC contract has no `setResearchModel`. Reason: the Architect pick uses `setRoleModel`.

### Helper threads

- An Architect spawns at most 6 helper threads (`RESEARCH_MAX_HELPERS`). Reason: a fixed bound keeps quota use safe. The bound is in the prompt only, and no server code enforces it.
- A helper shares the Architect's environment. It starts with `--parent-self` and `--lifecycle-owner-thread` set to the Architect. Reason: the helper reads the same checkout and reports to its Architect.
- A helper gets `--provider` and `--model` only when the Architect has a pick. Reason: the helper runs on the Architect's model.
- Each helper prompt states the read-only rule and the facts-only rule. Helpers do not spawn threads.
- A helper prompt never holds the question, its title or the goal. Reason: facts gathered without the desired outcome stay neutral.
- A helper has no managed row and no `chief_*` tools. Reason: not stated in the code.

### Architect model

- `architect` is a role of `chief_models`. The helper role is `research-helper`. Reason: each role has one model control.
- `setRoleModel({ role: "architect", selection })` stores a pick. `selection: null` clears it. Reason: the seed runs once, in the migration.

### Roster

- The roster counts a Chief `spawned` row as a call and as a success. Reason: a spawned Architect has no run outcome to count.
- The roster output keeps the shape `{ role, mode, calls, succeeded }`. Historical non-Chief rows count as before.

### Removed mechanisms

- No BB workflow runs research. Reason: the Architect decides its own work.
- No agent-call cap, per-mode timeout, server hard stop or unreported-run alert exists. Reason: the stall alert and `chief_stop` replace them.
- The `design: boolean` param is removed. Reason: the Architect decides the outcome.
- The `research_design` column is removed. Reason: the ready result's `Design:` line marks a Design, and `design.md` holds its text.
- Planner epic mode is removed. Reason: the Architect owns epics. See the decision [The Architect owns epics](../decisions/2026-12-01-architect-owns-epics.md).

## Design hand-off

After the user approves a Design, `chief_plan` binds that design to the planner. Reason: the planner builds from the approved design, not from a later edit of design.md.

### Inputs

- `architectThreadId` (CLI `--architect-thread thr_id`) names the Architect that produced the Design. Chief passes it with a one-line mission. Reason: the design comes from that Architect's thread.
- `undesignedReason` (CLI `--undesigned-reason "…"`) names why the work needs no design, in 1 to 300 characters. Reason: a small fix may skip the design, and the skip stays on record.
- Neither input may appear with the other, and neither may appear with `revises`. The CLI flags follow the same rule. Reason: one plan has one design source, and a revision inherits it.
- With research on, a plan with no `architectThreadId` and no `revises` needs `undesignedReason`. Reason: each plan records its design or its skip.
- With research off, neither input is required. When `undesignedReason` is given, the server accepts it and renders it in the brief. Reason: the design flow is off, but the skip still stays on record.
- `chief_plan` has no `epic` param. Reason: epic planning moved to the Architect.

### Refusals

`chief_plan` with `architectThreadId` refuses before any thread spawns and before Chief's checkout freshens. It refuses when:

- no row has that id,
- the row is not an Architect,
- the Architect is an epic Architect,
- another Chief owns the Architect,
- its last report is not ready,
- the design snapshot is absent and `design.md` is missing, blank or over 40,000 characters.

Reason: a plan must not start on an unapproved or unreadable design.

### Snapshots

- On a new binding, `bindDesign(architect, projectId)` creates missing snapshots in the Architect's artifact directory. `design-approved-r<seq>.md` holds the text of `design.md`. `facts-approved-r<seq>.md` holds the full ready result. A later initial bind to the same Architect and ready-report sequence reuses existing snapshots. Reason: reusing the exact approved design and fact report keeps the planner's inputs stable after edits or later approvals.
- Revision and forge call `approvedDesign(architectId, seq, projectId)` with the pair stored on the planner row. A later ready report does not change the pair. If the sequence is missing or either snapshot is missing or unreadable, revision refuses before checkout freshen or spawn, and forge refuses before its script runs. The lookup never recreates a file or reads live `design.md`. Reason: a missing or unreadable snapshot causes refusal, not a silent swap.
- The snapshots are write-once. An unreadable snapshot causes refusal, not replacement. Reason: the planner must read the same text on every run.
- The planner brief names both paths and never holds their text. Reason: a clipped copy loses content.

### Planner brief

- A planner with a design gets a `## Approved design` section before `## Problem`. It names both paths and says the design is its brief. Reason: the design sets the plan, and the title and mission only route the task.
- The section says the resolved decisions are settled. Reason: a plan must not reopen them.
- A wave that depends on an unconfirmed fact names that fact under `## Depends on unconfirmed facts`. Reason: an unconfirmed fact can be wrong.
- A revision gets the same section with the same paths. Reason: a revision builds on the same design.
- With `undesignedReason`, the brief gets one Context line: `Design discussion skipped: <reason>`.

### Pull request body

- A designed plan's pull request body holds the full design text after the plan block. The block holds the Architect id, the ready report sequence, a marker and the fact report path. Reason: reviewers read the approved design with the code.
- The body shows the fact report path only, not its text. Reason: the body has a size limit, and a 40,000-character design plus 8,000 characters of facts could exceed it.
- A reused pull request without the marker gets its body rewritten. If the marker is still missing, `chief_forge_init` refuses and asks for a new run. Reason: the design block must exist before review.
- A plan without a design keeps the pull request body it had before this change. Reason: existing plans must not change.

### Flow

1. Chief calls `chief_architect`.
2. The Architect reports a ready Design with a `Design:` line.
3. Chief calls `chief_plan` with `architectThreadId`.
4. Chief calls `chief_forge_init`.
5. Chief calls `chief_delegate` for the first wave.

For an epic, the flow is in [Epic flow](#epic-flow). It ends with `chief_epic`, and no planner starts.

## Migration

- Migration `managed_threads_v5` rebuilds `managed_threads`. It drops `plan_epic` and `research_design`. It rewrites role `researcher` to `architect`. Every other value keeps its value. Reason: the rebuild copies all columns.
- Migration `chief_models_v11` rebuilds `chief_models`. Its role check accepts `architect`. It rewrites role `researcher` to `architect`. Reason: the same rebuild pattern as v5.
- The same migration rewrites the role value in `chief_events`, `chief_scores` and `chief_lessons`. Reason: old rows keep their role name.
- The migration `ALTER TABLE managed_threads ADD COLUMN architect_mode TEXT` stores the mode. Its value is `epic` or null. Reason: nextAction and intake read the mode without a second query.
- The migration `chief_models_v9` adds role `researcher` to `chief_models`. It is historical and runs once. Reason: migrations run once.

## Related Decisions

- [The Architect picks its outcome](../decisions/2026-12-01-architect-picks-outcome.md)
- [The Architect owns epics](../decisions/2026-12-01-architect-owns-epics.md)
- [Design discussion runs in the researcher thread](../decisions/2026-11-18-crispy-design-discussion.md)
- [Researcher is a normal agent with a role model](../decisions/2026-11-17-researcher-normal-agent.md)
- Related specs: [checkout-freshness.md](checkout-freshness.md), [report-intake.md](report-intake.md), [observability.md](observability.md), [plan-chains.md](plan-chains.md), [work-list.md](work-list.md).
