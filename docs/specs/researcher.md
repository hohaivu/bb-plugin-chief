# Researcher

## Purpose

The Researcher domain lets Chief start a read-only Researcher thread for one question. The Researcher gathers neutral facts through helper threads, then reports an Answer to Chief. Chief relays the Answer to the user.

The Researcher never designs and never asks the user. A planner does both. See [plan-chains.md](plan-chains.md#planner-research-binding).

The Researcher reports through `chief_report`.

## Domain Terms

- **Researcher**: a managed thread with role `researcher`. It reads code and writes no code.
- **Question**: the text of the `question` param: the issue or the user's request in full.
- **Answer**: the ready result of a Researcher. It holds the facts, the answer and a recommendation for Chief.
- **Stage**: one step of the Researcher's brief. Stage 1 writes neutral questions. Stage 2 gathers facts from helpers.
- **Helper thread**: a plain BB thread that a Researcher spawns for one part of its question. It has no managed row and no `chief_*` tools.
- **Researcher pick**: the `researcher` row of Chief models by machine, for one host. A Researcher runs on that model. Its helpers run on the research-helper pick when one is stored.
- **Research call**: one `chief_research` call. Each call writes one `chief_research_calls` row.
- **Lifecycle alert**: the Chief alert that `chief_report` creates. [report-intake.md](report-intake.md) defines it.
- **Stall alert**: the generic alert from the supervisor loop in `src/runtime/lifecycle.ts`.

## Ownership and Entry Points

| Entry point | File | Role |
| --- | --- | --- |
| `chief_research` | `src/tools/research.ts` | Registers the tool, its params and its description. |
| `createResearcher` | `src/research/researcher.ts` | Check the caller and write the research call row. |
| `startResearcher` | `src/research/researcher.ts` | Check the model, cooldown, quota and checkout, then spawn the Researcher. |
| `researcherBrief` | `src/research/researcher.ts` | Build the Researcher's prompt from `src/prompts/researcher/contract.md`. |
| `researchStages` | `src/research/researcher.ts` | Fill `src/prompts/research/stages.md`. The planner uses the same file. |
| `researcherNextLine` | `src/research/researcher.ts` | Give the Next line of a Researcher's alert and roster row. |
| `launchModes` | `src/runtime/delegation.ts` | Resolve the permission mode and the helper execution of a launch. |
| `nextAction` | `src/runtime/nextAction.ts` | Choose the Next line of each alert and roster row. |
| `checkReport` | `src/report/reportIntake.ts` | Refuse `waitingOnUser` from a Researcher. |
| `chief_models`, `setRoleModel` | `src/runtime/host.ts` | Read and write the Researcher pick. |
| `bb.agents.configure` | `src/runtime/host.ts` | Give Chief the `chief_research` tool and its instruction. |
| `managed_threads_v6`, `chief_models_v12` | `src/db/migrations.ts` | Store the role `researcher`. |

## Flows and States

### Start a Researcher

1. Chief calls `chief_research` with `question`, and optionally `branch`.
2. `createResearcher` checks the caller.
3. `startResearcher` reads Chief's environment and the host of that environment.
4. `managedSpawn.prepare` resolves the Researcher's execution: the usable pick, else the BB default.
5. `startResearcher` refuses when the target model cools down or the preflight check blocks it.
6. `startResearcher` refuses when there is no `branch` and no reusable environment.
7. Without a `branch`, `freshenCheckout` fast-forwards Chief's checkout once.
8. `managedSpawn.launch` starts the Researcher with Chief's permission mode and writes its managed row.
9. The tool returns the Researcher thread id at once.

### Caller check

The first failing check decides the refusal.

| Caller | Outcome |
| --- | --- |
| Active registered Chief | Allowed. |
| Finished Chief (state `complete`, `archived` or `deleted`) | Refused: `chief_research is available only to an active Chief.` |
| Planner, Researcher, worker, reviewer, advisor or unmanaged thread | Refused with the same text. |

### Researcher model

- A usable Researcher pick sets the Researcher's execution. The Researcher runs on that model.
- Its helpers run on the research-helper pick when one is stored and usable. Otherwise they run on the Researcher's execution.
- With no pick, or an unusable pick, the execution is empty. The Researcher runs on the BB default.
- Chief's own model is not read at runtime.

### Environment

| Call | Environment | Freshen |
| --- | --- | --- |
| No `branch` | Reuses Chief's environment. | Once, after every refusal check. |
| With `branch` | A fresh worktree on the branch (`worktreeEnvironment`). | No. |
| No `branch` and no reusable environment | Refused before any spawn. | No. |

### Researcher work

The Researcher follows its brief in two stages:

1. Stage 1, Context: it reads the question and writes neutral questions about how the code works today. A question never names the goal or the proposed change.
2. Stage 2, Research: it groups the questions into vertical slices and starts one helper per slice, from 1 to 6 helpers. It does not answer a question itself before the helpers report.

Stage 2 steps:

1. Give each helper a prompt with only the read-only rule, its questions, the fact format and the facts-only rule. A helper prompt never holds the question, its title or the goal.
2. Work on the rest while the helpers run.
3. Wait for each helper with `bb thread wait <id> --status idle --timeout 540s`. Read its answer with `bb thread output <id>`.
4. Stop a helper that failed or is still not idle after a second wait. List it as a failure.
5. Check every fact the result relies on against the code. Mark or drop facts the evidence does not support.
6. Stop every helper still running, then report.

The Researcher never polls with sleep loops.

### Answer outcome

The Researcher reports ready with the Answer: the fact report, the answer and a recommendation. Chief relays the answer and the recommendation to the user. No user question runs in the Researcher thread.

### Next line

`researcherNextLine` gives the Next line of a ready Researcher: relay the answer and the recommendation to the user, then complete the Researcher.

### Report

- Every ready report starts with the line `Helpers: <n>`. `Helpers: 0` means it gathered no helper facts.
- The fact report has a `## Facts` section (each fact with its file:line evidence) and an `## Unconfirmed` section.
- Failed or stopped helpers are named. A question with no fact makes the result partial.
- When nothing usable comes back, the Researcher reports blocked. It names the cause as the blocker.

### Supervision

- A Researcher is supervised like every other managed thread: the stall alert, `chief_stop` and `chief_continue`.
- A ready Researcher is completed by the sweep. Reason: its Answer needs no further owner action.

## Contracts

### Chief-only tool

- `chief_research` is Chief-only. Reason: Chief decides when a Researcher runs. A planner uses its own helper threads.
- `question` is 1 to 4,000 characters after trimming. Reason: not stated in the code.
- The tool takes no outcome flag. The Researcher always answers. Reason: a design needs a planner.
- `branch` is optional, 1 to 300 characters, and only Chief may pass it. Reason: a Researcher already reads its own worktree.
- Every call writes one `chief_research_calls` row. `outcome` is `spawned` or `error`. Reason: the roster counts research calls.
- Every refusal happens before any thread exists. Reason: a refused call leaves Chief's checkout as it was.
- The reply names the Researcher thread and its title, then says `Do not poll: end your turn.` Reason: the report arrives as a lifecycle alert.
- The title is `Research · <question clipped to 60 characters>`.

### Researcher start

- The spawn goes through `managedSpawn.prepare` with role `researcher`. Reason: the Researcher uses the same model path as a worker.
- A target that cools down refuses the call before any spawn. Reason: a spawn on a cooling model would fail.
- A provider with status `not_installed` refuses the call. The message names the provider and asks for another pick. Reason: a provider that is not installed cannot run.
- A usage window at 100% does not refuse the call. The Researcher starts, and BB logs a warning that names the window and the percent. Reason: the usage reading describes one account.
- An `unauthenticated` or `expired` status does not refuse the call. BB logs a warning and the Researcher starts. Reason: a pooled or proxied host can still serve the provider.
- A refused call does not freshen Chief's checkout. Reason: a refusal leaves the checkout as it was.

### Researcher rows

- `waitingOnUser` is refused for a Researcher, in every state. Reason: a Researcher never asks the user.
- A Researcher never sets `waiting_on_user`. Reason: no user wait exists for it.
- A Researcher stores no outcome column. Reason: its ready result holds the Answer.

### Helper threads

- A Researcher spawns at most 6 helper threads (`RESEARCH_MAX_HELPERS`). Reason: a fixed bound keeps quota use safe. The bound is in the prompt only, and no server code enforces it.
- A helper shares the Researcher's environment. It starts with `--parent-self` and `--lifecycle-owner-thread` set to the Researcher. Reason: the helper reads the same checkout and reports to its Researcher.
- A helper gets `--provider` and `--model` from its helper execution: the research-helper pick when stored, else the Researcher's execution. Reason: not stated in the code.
- Each helper prompt states the read-only rule and the facts-only rule. Helpers do not spawn threads.
- A helper has no managed row and no `chief_*` tools. Reason: not stated in the code.

### Researcher model

- `researcher` is a role of `chief_models`. The helper role is `research-helper`. Reason: each role has one model control.
- `setRoleModel({ role: "researcher", selection })` stores a pick. `selection: null` clears it. Reason: the seed runs once, in the migration.

### Roster

- The roster counts a Chief `spawned` row as a call and as a success. Reason: a spawned Researcher has no run outcome to count.
- The roster output keeps the shape `{ role, mode, calls, succeeded }`.

### Removed mechanisms

- The design outcome is removed. Reason: the planner owns design-free planning. See [plan-chains.md](plan-chains.md#planner-research-binding).
- The Researcher has no user question, no design discussion and no epic mode. Reason: one planner thread asks and plans.
- No BB workflow runs research. Reason: the Researcher decides its own work.
- No agent-call cap, per-mode timeout, server hard stop or unreported-run alert exists. Reason: the stall alert and `chief_stop` replace them.

## Migration

- Migration `managed_threads_v6` rebuilds `managed_threads`. Its role check accepts `researcher`. It rewrites role `architect` to `researcher`, and it moves `architect_mode` to `plan_mode`. Reason: the rebuild copies all columns.
- Migration `chief_models_v12` rebuilds `chief_models` with role `researcher`. It rewrites role `architect` to `researcher`. Reason: the same rebuild pattern as v6.
- The same migrations rewrite the role value in `chief_events`, `chief_scores`, `chief_lessons` and `chief_research_calls`. Later migrations drop `chief_scores` and `chief_lessons`. Reason: old rows keep their meaning.
- Migrations `managed_threads_v5` and `chief_models_v11` are historical and run once.

## Related Decisions

- [One planner researches, asks and plans](../decisions/2026-12-08-planner-owns-research.md)
- [Researcher is a normal agent with a role model](../decisions/2026-11-17-researcher-normal-agent.md)
- Related specs: [plan-chains.md](plan-chains.md), [checkout-freshness.md](checkout-freshness.md), [report-intake.md](report-intake.md), [work-list.md](work-list.md).
