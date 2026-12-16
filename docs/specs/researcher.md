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
| `startResearcher` | `src/research/researcher.ts` | Check the model, cooldown and quota, prepare the base, then spawn the Researcher in a fresh worktree. |
| `researchBase` | `src/runtime/checkout.ts` | Fetch `origin/<base>` and point `chief-research/<base>` at it. Never throws. |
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
6. `startResearcher` sets the base: `branch`, else the default branch of Chief's environment. It refuses an invalid `branch` before this step.
7. `researchBase` fetches `origin/<base>` and points `chief-research/<base>` at it, unless Chief does not own that ref. A failed fetch uses the cached `origin/<base>` SHA only when one exists and the ref passes the checks. Otherwise the run takes a fallback (see Environment).
8. `managedSpawn.launch` starts the Researcher in a new managed worktree with Chief's permission mode, and writes its managed row. The worktree is cut from `chief-research/<base>`, or from the usual base on a fallback (see Environment).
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

Every new Researcher runs in a new managed worktree. It never reads or fast-forwards Chief's checkout. A Researcher started before this change can still read it (see [checkout-freshness.md](checkout-freshness.md#busy-check)).

| Case | Worktree base | Row `branch` | Reply names |
| --- | --- | --- | --- |
| Base prepared (`researchBase` succeeds) | `chief-research/<base>`, which equals `origin/<base>` | `<base>` | `origin/<base> at <sha12>` |
| Fetch failed, cached `origin/<base>` used (the SHA exists and the ref passes prep) | `chief-research/<base>` | `<base>` | `origin/<base> at <sha12>`, plus one warning line |
| Explicit `branch`, prep skipped or failed | The named `branch`, with the task branch sync | `branch` | `on branch <branch>`, plus one warning line |
| No `branch`, prep skipped or failed | BB's default base | `<base>` (the default branch) | BB's default base, plus one warning line |
| Base unknown (no default branch, or Chief's environment unreadable) | BB's default base | none | BB's default base, plus one warning line |

`<base>` is the `branch` param, else the default branch of Chief's environment. Reason: an explicit branch names the base the owner chose, so the fallback keeps that name.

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
- `branch` is optional, 1 to 300 characters, and only Chief may pass it. It names the base of the fresh worktree, in place of the default branch. Reason: only Chief chooses the base.
- `branch` is trimmed of surrounding whitespace before validation. The trimmed name must be a literal Git branch name. Whitespace inside the name, wildcards, refspecs and a leading `-` are refused before any git runs. Reason: a wildcard refspec would write several refs.
- Every call writes one `chief_research_calls` row. `outcome` is `spawned` or `error`. Reason: the roster counts research calls.
- Every refusal happens before any thread exists. Reason: a refused call leaves the repository as it was.
- The reply names the Researcher thread and its title. It names the base it reads, then says `Do not poll: end your turn.` Reason: the report arrives as a lifecycle alert.
- The title is `Research · <question clipped to 60 characters>`.

### Research base

- Every Researcher starts in a new managed worktree. Reason: a Researcher must read the latest code on origin, not Chief's checkout.
- The base is `chief-research/<base>`, a local ref that Chief owns. Reason: BB cuts a named-branch worktree only from a local ref.
- `researchBase` never throws. Reason: a failed prep must not stop the Researcher's spawn.
- Prep runs in the project checkout on the worktree host, and that host must be the primary host. Reason: a local ref exists only in the repository where it was written.
- A failed fetch never fails the run. When a cached `origin/<base>` SHA exists and the research ref passes preparation, the Researcher starts from that SHA, and the reply carries one warning line. Otherwise the run takes the fallback in the Environment table, with its prep warning. Reason: a known stale base is better than no answer.
- A warning-only prep result on an explicit `branch` starts the Researcher on that branch, with the task branch sync and one warning line. Reason: the owner named that base.
- A warning-only prep result without `branch` starts the Researcher on BB's default base, with one warning line. Reason: the run still starts.
- A `chief-research/<base>` ref that Chief did not write is never moved. The run takes the warning-only fallback. Reason: moving it would drop a user's commits or move a checked-out worktree.
- The Researcher's row `branch` is `<base>` whenever the base is known. Reason: the report stamp compares `origin/<base>`.
- A Researcher with no known base starts on BB's default base, with the warning `Default branch unknown`. Reason: no base is known to prepare.
- A warning line keeps the SHA it names. The branch name in it is clipped to 80 characters. Reason: the owner must see which commit the Researcher reads.

### Researcher start

- The spawn goes through `managedSpawn.prepare` with role `researcher`. Reason: the Researcher uses the same model path as a worker.
- A target that cools down refuses the call before any spawn. Reason: a spawn on a cooling model would fail.
- A provider with status `not_installed` refuses the call. The message names the provider and asks for another pick. Reason: a provider that is not installed cannot run.
- A usage window at 100% does not refuse the call. The Researcher starts, and BB logs a warning that names the window and the percent. Reason: the usage reading describes one account.
- An `unauthenticated` or `expired` status does not refuse the call. BB logs a warning and the Researcher starts. Reason: a pooled or proxied host can still serve the provider.
- A refused call runs no git and creates no `chief-research/` ref. Reason: a refusal leaves the repository as it was.

### Researcher rows

- `waitingOnUser` is refused for a Researcher, in every state. Reason: a Researcher never asks the user.
- A Researcher never sets `waiting_on_user`. Reason: no user wait exists for it.
- A Researcher stores no outcome column. Reason: its ready result holds the Answer.

### Helper threads

- A Researcher spawns at most 6 helper threads (`RESEARCH_MAX_HELPERS`). Reason: a fixed bound keeps quota use safe. The bound is in the prompt only, and no server code enforces it.
- A helper shares the Researcher's environment. It starts with `--parent-self` and `--lifecycle-owner-thread` set to the Researcher. Reason: the helper reads the same fresh worktree and reports to its Researcher.
- `startResearcher` marks the Researcher thread read-only for the command guard. The Researcher's own worktree is marked too, so a helper is covered when its provider has a hook (claude-code or pi). Reason: helpers share the environment under their own thread ids.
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
- [Every Researcher runs in a fresh origin worktree](../decisions/2026-12-12-researcher-fresh-origin-worktree.md)
- Related specs: [plan-chains.md](plan-chains.md), [checkout-freshness.md](checkout-freshness.md), [report-intake.md](report-intake.md), [work-list.md](work-list.md).
