# Checkout Freshness

## Purpose

The checkout freshness domain fast-forwards Chief's checkout only before a planner that shares it reads it, and on `chief_sync`. A Researcher started by this change never reads Chief's checkout. It reads a new worktree cut from origin's tip. A legacy Researcher that still runs in Chief's checkout blocks a fast-forward while it is busy (see Busy check). The domain also records in each Researcher and planner report which commit that reader saw. A reader started on a branch gets its own worktree on that branch, and it does not read Chief's checkout. Before that worktree starts, the server runs the task branch sync. The sync fetches the task branch, which refreshes `refs/remotes/origin/<branch>` and writes `FETCH_HEAD`. It then moves the local branch ref to origin's tip when a guard allows it. The sync never changes HEAD, the index, or the working tree of the project checkout.

## Domain Terms

- **Checkout**: the working tree of a git repository. Chief runs in one checkout.
- **Reader**: a Researcher or a planner. Both read code and write no code.
- **Default branch**: the `defaultBranch` field of Chief's environment, for example `main`.
- **Fast-forward**: moving HEAD forward to `origin/<default branch>` with `git merge --ff-only`. It never rewrites history.
- **Skip**: a fast-forward that Chief does not do. A skip adds one warning line and never stops the spawn.
- **Primary host**: the host that runs the plugin server. The server runs git only in checkouts on this host.
- **Stage**: one bounded step of the freshness call, for example one SDK read.
- **Stamp**: the `Read at <sha>` text in a reader's report alert and report file.
- **Shares**: a planner shares Chief's checkout when Chief's environment path equals the project source path.
- **Recorded branch**: the `branch` value in a reader's thread row. It is null when the reader started without a branch.
- **Branch reader**: a Researcher or planner with a recorded branch. It runs in its own worktree on that branch.
- **Task branch**: the Git branch of a plan chain. Origin holds its current state.
- **Local ref**: the branch ref `refs/heads/<branch>` in the project repository. BB cuts a named-branch worktree from it.
- **Task branch sync**: the step that points a local ref at origin's tip before a worktree starts. See Task branch base.
- **Old-value guard**: a ref write that git refuses unless the ref still holds the SHA the caller expects.
- **Research base**: the Chief-owned local ref `chief-research/<base>`, which nothing checks out. It is pointed at `origin/<base>` before each Researcher worktree is cut. Chief records the SHA it wrote in the repository config, and it moves the ref only when that record matches.

## Ownership and Entry Points

| Entry point | File | Role |
| --- | --- | --- |
| `fastForward`, `commitStamp`, `stampLine`, `pointBranchAtOrigin`, `pointResearchBase`, `isLiteralBranchName` | `src/forge/checkoutSync.ts` | Run git and build the stamp text. `pointBranchAtOrigin` runs the task branch sync's git steps. `pointResearchBase` fetches `origin/<base>` and points the research base at it. `isLiteralBranchName` rejects wildcards and refspecs before any refspec is built. |
| `freshenChiefCheckout`, `syncChiefCheckout`, `syncTaskBranch`, `researchBase`, `reportStamp`, `serverCheckout`, `stageRead` | `src/runtime/checkout.ts` | Decide whether to fast-forward, run the task branch sync, prepare the research base, and read the stamp. `reportStamp` is an adapter of the report intake. |
| `createManagedSpawn` (`launch`) | `src/research/managedSpawn.ts` | Run the task branch sync before a managed launch on a named branch, unless the caller passes `baseSynced`. |
| `startResearcher` | `src/research/researcher.ts` | Set the base, prepare it, and start a Researcher in a fresh worktree. Build the tool reply. |
| `startPlan`, `startConsult`, `startPlanConsult`, `startWorkerConsult` | `src/runtime/delegation.ts` | Start a planner or advisor, in the project default or on a branch. `startWorkerConsult` starts a worker advisor in the worker's own environment. |
| `chief_plan`, CLI `plan` | `src/tools/plan.ts`, `src/runtime/cli.ts` | Build the tool and CLI replies. |
| `report` (`createReportIntake`) | `src/report/reportIntake.ts` | Save a report and deliver the alert. `report-intake.md` describes it. |
| `reportAlert`, `reportFileBody` | `src/report/reportIntake.ts` | Lay out the alert and the report file. |

## Baseline: Behaviour Before the Fast-Forward

Historical: this section describes the code before this change. It is not the current contract. The next sections describe the current behaviour.

### Researcher start

- `chief_research` from Chief calls `startResearcher` in `src/research/researcher.ts`.
- `startResearcher` refuses on the Researcher model's cooldown and quota. It has no call cap. It reads `environmentId`, which can be null.
- `startResearcher` then refuses when `environmentId` is null, because the thread has no reusable environment.
- Every refusal happens before any thread exists.
- The Researcher reuses Chief's own environment (`{ type: "reuse" }`). The code has no fallback to a fresh worktree.
  Reason: the Researcher reads Chief's working tree.
- The code runs no git command and no freshness step before the spawn.
- `startResearcher` returns `Started Researcher thread <id> (<title>). It answers in your checkout and reports through chief_report; the report arrives as a lifecycle alert. Do not poll: end your turn.`

### Planner start

- `chief_plan` and CLI `plan` both call `startPlan` in `src/runtime/delegation.ts`.
- `startPlan` resolves the owning Chief and the revision input.
- The planner launches with `{ type: "project-default" }`. Chief also launches with `project-default`.
  Reason: a planner is read-only work in the project default environment.
- The code runs no git command and no freshness step before the spawn.
- `startPlan` returns `{ threadId, title, projectId }`.
- The `chief_plan` tool returns `Started planner “<title>” in thread <id>. Its ready alert lists the wave schedule and the exact next call.`
- CLI `plan` returns `Started planner “<title>” in <id>.` In `--json` mode it prints the `startPlan` result as JSON.

### Report delivery

1. The report intake (`report`) validates the report and loads the thread row.
2. `store.batch` reserves the report sequence number, saves the report state, and writes a pending alert in one transaction. The pending alert key is `report:<cycle>:pending-<seq>`.
3. `reportAlert` lays out the full alert. A report file is written when the result is long or the alert is clipped.
4. `store.attachReportFiles` attaches the files. `alertChief` delivers the alert.

Reason for the transaction: a crash before the full alert still leaves Chief a pointer.

The alert has no commit stamp. `reportAlert` puts the title line, then `State: <state>`, then the other required lines. `reportFileBody` writes the title, then `State:`, `Next:`, and the other sections.

## Flows and States

### Start on a branch

Chief names a branch with `branch` on `chief_plan` or `chief_consult`. The role then runs in a new BB managed worktree based on that branch. A Researcher always runs in a fresh worktree (see Research start).

| Call | Environment | Freshness call |
| --- | --- | --- |
| `chief_plan` with `branch`, or a revision with no `branch` of a planner that has a recorded branch | Managed worktree on that branch | None (task branch sync only) |
| `chief_consult` with `branch` and no `workerThreadId` | Managed worktree on `branch` | None (task branch sync only) |
| `chief_consult` with `workerThreadId` | The worker's own environment (reuse) | None |
| Plan consult with no `branch`, of a planner that has a recorded branch | Managed worktree on the planner's branch | None (task branch sync only) |

- The launch names a host, a managed worktree, and the base branch. It never reuses Chief's environment and never uses `project-default`.
- The launch stores `branch` in the thread row. The busy check and the report stamp read it.
- Before the spawn, the server runs the task branch sync. The sync never blocks the spawn (see Task branch base).

### Research start

`chief_research` never calls `freshenChiefCheckout`. It prepares a research base instead.

1. `startResearcher` refuses an invalid `branch` before any git runs.
2. `startResearcher` sets the base: `branch` when Chief names one, else the `defaultBranch` of Chief's environment.
3. `researchBase` runs `pointResearchBase` under a 30 s deadline, in the project checkout on the worktree host.
4. `pointResearchBase` fetches `origin/<base>` under a sub-deadline that leaves 3 s (`RESEARCH_LOCAL_RESERVE_MS`). A failed or timed-out fetch records the reason. The cached `origin/<base>` SHA is used only when step 5 passes, and a missing cached SHA skips.
5. `pointResearchBase` points `refs/heads/chief-research/<base>` at the `origin/<base>` SHA. It skips the write when Chief does not own the ref or a worktree has it checked out.
6. `launch` starts the Researcher in a managed worktree cut from `chief-research/<base>`, with `baseSynced` set, so no task branch sync runs.

When `researchBase` returns a warning only, `startResearcher` uses BB's usual base instead: the named `branch` with the task branch sync, or BB's default base when no branch is named (see researcher.md Environment).

### Fast-forward before a spawn

`chief_plan` and CLI `plan` call `freshenChiefCheckout` after every refusal check, unless the call names a branch (see Start on a branch). The call returns `null` or one warning line.

1. `serverCheckout` reads Chief's thread, its environment, and the primary host.
2. The server decides whether the reader shares Chief's checkout (see Planner sharing).
3. The server checks for a running reader in the checkout.
4. `fastForward` fetches `origin/<default branch>` and merges it with `--ff-only`.
5. The server spawns the reader. A warning, if any, follows the normal reply text.

`fastForward` runs these checks in order. The first failed check skips.

1. Tracked files have uncommitted changes. Untracked files do not count.
2. `git fetch` fails.
3. HEAD has commits that `origin/<default branch>` does not have.
4. HEAD already equals `origin/<default branch>`. The result is `{ from, to }` with equal values.
5. Fewer than 10 s remain before the merge.
6. `git merge --ff-only --no-overwrite-ignore` fails.

### Planner sharing

Sharing has three values.

| Value | Meaning | Planner call |
| --- | --- | --- |
| yes | Both paths are known and equal. | Continue to the busy check and the fast-forward. |
| no | Both paths are known and differ. | Run no git. Add no warning. |
| unknown | A lookup failed or a path is missing. | Run no git. Add the warning `could not tell whether the planner shares it`. |

The sharing value applies only to a planner call without a `branch`.

### Busy check

A reader blocks the fast-forward when all of these conditions hold:

- It belongs to this Chief.
- Its stored state is not terminal.
- Its recorded branch is null.
- It is a planner whose sharing is not `no`, or a Researcher.

The live read then decides the block:

- The live read succeeds. A planner blocks when its live status is `active`, `starting`, `stopping`, or `pending`. A Researcher blocks only when its live environment is Chief's environment and its live status is one of those statuses.
- The live read fails or times out. The reader counts as busy and blocks, for a planner and for a Researcher.

A Researcher whose live read succeeds in an environment other than Chief's never blocks, in any state. Reason: it reads its own worktree. This exemption needs a successful read. A reader of another Chief never blocks. A reader with a recorded branch never blocks, because it runs in its own worktree. A Researcher on Chief's environment blocks while it is busy. Reason: a Researcher started before the fresh-worktree change still reads Chief's checkout.

### Skip causes

Each skip causes one warning line and never stops the reader from starting.

| Cause | Warning reason |
| --- | --- |
| A planner or legacy Researcher is running | `<role> <id> is still running in it` |
| Tracked uncommitted changes | `it has uncommitted changes` |
| Local commits ahead | `its branch has <n> commit(s) not on origin/<branch>` |
| Fetch failure | `git fetch failed: <text>` |
| Merge failure | `git merge --ff-only failed: <text>` |
| Fewer than 10 s before the merge | `timed out before the merge` |
| Checkout on another host | `the checkout is on a remote host, not the plugin server` |
| Unknown path, thread, or environment | `no environment`, `no checkout path`, or the clipped error |
| Unknown default branch | `default branch unknown` |
| Stage or git timeout | `timed out` |
| Planner sharing unknown | `could not tell whether the planner shares it (<cause>)` |

The warning has this form: `Did not fast-forward your checkout to origin/<branch or "the default branch">: <reason>. The <reader> reads it as it is.`

### Reply text

- The tool reply keeps its existing text first. The warning follows on a new line.
- When the fast-forward succeeds, the checkout is already current, or a planner is confirmed separate, the reply equals the reply before this change.
- `startPlan` adds a `warning` key to its result only when a warning exists. The CLI `--json` output has no new key otherwise.
- CLI `plan` appends the warning to its text the same way.

### Report stamp

The report intake (`report`) calls `reportStamp` for a Researcher or planner report. Worker, reviewer, and advisor alerts do not change.

1. `store.batch` commits the report state, the sequence number, and the pending alert.
2. `reportStamp` reads the reporter's own checkout. A Researcher reads its own worktree, cut from `chief-research/<base>` or, on a fallback, from BB's usual base.
3. `commitStamp` reads `git rev-parse HEAD`. A failure here omits the stamp.
4. `commitStamp` then reads `git ls-remote origin refs/heads/<compared branch>`. The compared branch is the recorded branch, else the default branch. A failure here drops only the comparison.
5. `reportAlert` puts the stamp line after `State:`, clipped to 160 characters. `reportFileBody` puts it after `State:`.

The stamp text is `Read at <12 hex>`. When `ls-remote` returns a different SHA, the text adds `; <compared branch> is now <12 hex>, so this answer may be stale`.

## Contracts

Each contract carries its reason.

### Fast-forward

- `fastForward` never throws. Reason: a skip must never stop a spawn.
- `fastForward` moves HEAD forward to `origin/<default branch>` or leaves HEAD unchanged. Reason: the old HEAD must stay an ancestor.
- `fastForward` creates no merge commit, reset, stash, or change to untracked files or other branches. Reason: Chief's checkout may hold work that belongs to the user.
- A second `fastForward` returns `{ from: X, to: X }` and leaves HEAD unchanged. Reason: a repeat call has no effect.
- The server calls `freshenChiefCheckout` after every refusal check. A refused call leaves HEAD unchanged. Reason: a refused call must change nothing.
- The server runs git only in a checkout on the primary host. Reason: the plugin server cannot run git on a remote host.
- A planner call runs no git unless both paths are known and equal. Reason: a failed lookup is not proof of a separate worktree.
- The merge starts only when at least 10 s remain. Reason: a deadline must not kill a merge halfway through a working tree update.
- A merge retry starts only when at least 10 s remain. Each merge attempt needs the full reserve, not only the first. Reason: an under-budget retry can meet the deadline halfway through a working tree update.
- The merge uses `--no-overwrite-ignore`. An ignored untracked file that `origin/<default branch>` adds stays unchanged, and the merge fails as a skip. Reason: git replaces such a file by default, and the user's file is lost.

### Branch start

- A `chief_plan`, plan consult or advisor call without `branch` and without `workerThreadId` launches with the same environment and freshness calls as before this change. Reason: existing planner and advisor callers must see no change. A `chief_research` call does not follow this rule. See Research start and Research base.
- A `chief_plan` or advisor call with `branch` never calls `freshenChiefCheckout`. Reason: the reader does not read Chief's checkout.
- Only planners that can be in Chief's checkout, and legacy Researchers in it, delay its fast-forward. A planner with a recorded branch never delays it. Reason: that planner runs in its own worktree.
- A Researcher whose live read succeeds in an environment other than Chief's never delays the fast-forward. A legacy Researcher on Chief's environment delays it while it is busy, and a Researcher whose live read fails delays it. Reason: a new Researcher never reads Chief's checkout, but a legacy one still does, and a failed read cannot show which one runs.
- `chief_consult` with both `workerThreadId` and `branch` is refused before any thread exists. Reason: a worker's worktree and branch belong to the worker.
- `chief_research` from a caller other than Chief is refused before any thread exists. Reason: only Chief starts a Researcher.
- The Researcher's prompt never contains `branch`. Reason: the Researcher's own `chief_research` call would refuse it.
- A plan revision with no `branch` inherits the recorded branch of the plan it revises. Reason: the revision plans the same branch as the plan it revises.
- A plan consult with no `branch` uses its planner's recorded branch when it has one. Reason: the advisor reviews the planner's branch.
- A worker consult reuses the worker's environment and runs no sync or git command. Reason: the advisor must see the idle worker's uncommitted and unpushed state. Code: `startWorkerConsult` and `launchAdvisor` in `src/runtime/delegation.ts`.

### Task branch base

- `createManagedSpawn` calls `syncTaskBranch` before it spawns a thread in a managed worktree on a named branch. Reason: BB cuts that worktree from the local ref.
- A launch with `baseSynced: true` runs no task branch sync. Reason: the caller already prepared the named base through `researchBase`.
- The sync covers every other such launch. That includes workers, Spec Writers, planners, advisors, and branch reviews.
- A launch with a `reuse`, `project-default`, or default environment runs no sync and no git command. Reason: those launches do not cut a worktree from a named branch.
- `syncTaskBranch` reads the project's default source, or its first source, through SDK lookups. Reason: the sync needs the host and path of the project checkout.
- `syncTaskBranch` skips a project whose checkout is not on the primary host. Reason: the server runs git only on the primary host.
- `syncTaskBranch` has one absolute deadline of 30 s, and the deadline starts before its first SDK lookup. Reason: a stalled lookup must not hold the launch past the bound.
- Each SDK lookup in the sync runs under `min(5 s, time left)`. Reason: one slow lookup must not use the whole budget.
- `syncTaskBranch` logs one warning line for each lookup error, timeout, missing path, or git skip. Reason: one owner keeps each failure to one line.
- `pointBranchAtOrigin` fetches only `refs/heads/<branch>` from origin, into `refs/remotes/origin/<branch>`. Reason: origin holds the current state of the task branch.
- The fetch ignores configured fetch mappings, does not prune, and does not recurse into submodules. Reason: a configured mapping such as `+refs/heads/<branch>:refs/heads/<branch>` would write the local ref without the guards below.
- Git writes `FETCH_HEAD` on every fetch. Reason: this is a Git behaviour that the sync does not suppress.
- `pointBranchAtOrigin` creates the local ref with `git branch` when it is missing. Reason: BB needs a local ref to cut the worktree from, and `git branch` refuses to overwrite an existing ref.
- `pointBranchAtOrigin` moves the local ref to origin's tip when the local ref is an ancestor of origin's tip. Reason: the forge writes the local ref once, at an empty `Start:` commit, and no code moves it after that.
- `pointBranchAtOrigin` also moves the local ref to origin's tip when the local commits past the merge base have the same tree ID as the merge base. Reason: such commits are empty `Start:` commits and hold no work.
- `pointBranchAtOrigin` compares tree IDs, not `git diff` output, for the empty-commit check. Reason: config such as `diff.ignoreSubmodules` can hide a changed file or submodule pointer from `git diff`.
- `pointBranchAtOrigin` keeps the local ref when its tree ID differs from the merge base tree ID. Reason: a move could leave that work without a branch.
- `pointBranchAtOrigin` keeps the local ref when origin has no such branch. Reason: origin is the source of the task branch.
- `pointBranchAtOrigin` keeps the local ref when a worktree has the branch checked out. Reason: `git update-ref` does not refuse a checked-out branch, so the sync checks the worktree list before the write.
- `pointBranchAtOrigin` moves the local ref with `git update-ref`, and the old value is the SHA that the sync validated. Reason: the old-value guard makes git refuse the write when another writer moved the ref after the check.
- A refused write keeps the local ref as the other writer left it. Reason: the sync never overwrites a commit that it did not validate.
- `pointBranchAtOrigin` never changes HEAD, the index, or a file in the project checkout, and it never pushes. Reason: the sync moves refs only.
- A second sync with the same origin tip changes no local ref. Reason: a repeat call has no effect.
- A sync failure never throws and never stops the spawn. Reason: a skip must never stop a spawn, and the worker's `git merge --ff-only` step stays the backstop.

### Research base

- `researchBase` never throws. Reason: a failed prep must not stop a spawn.
- `researchBase` runs under one absolute deadline of 30 s, and each SDK lookup runs under `min(5 s, time left)`. Reason: the same bound as the task branch sync.
- `researchBase` uses the project source on the worktree host. It skips when that host has no project source, or when the host is not the primary host. Reason: the server runs git only on the primary host, and the ref must exist in the repository the worktree is cut from.
- `pointResearchBase` returns a skip and runs no git for a base that is not a literal branch name. Reason: a wildcard refspec such as `feature/*` would write several refs.
- `pointResearchBase` fetches only `refs/heads/<base>` from origin, into `refs/remotes/origin/<base>`. Reason: origin holds the current state of the base.
- The fetch uses the same arguments as `pointBranchAtOrigin`. Reason: a configured mapping would write other refs.
- The fetch stops 3 s before the absolute deadline (`RESEARCH_LOCAL_RESERVE_MS`). Reason: the cached `origin/<base>` read and the ref write still have time after a slow fetch.
- A failed fetch, or a fetch that hits its sub-deadline, counts as a fetch failure. Reason: a failed fetch must not fail the run.
- After a fetch failure, `pointResearchBase` returns the cached `origin/<base>` SHA with the reason, when the ref passes the checks below. Reason: the run starts from the last known base. With no cached SHA, it returns a skip.
- With no `origin/<base>` ref, `pointResearchBase` returns a skip and writes no ref. Reason: no origin tip exists to point at.
- `pointResearchBase` skips a `refs/heads/chief-research/<base>` that is symbolic. Reason: a move through it would change its target.
- `pointResearchBase` skips a `refs/heads/chief-research/<base>` that Chief did not write. Reason: a branch with that name made by a user holds work that a move would drop.
- Chief records the SHA it wrote in `branch.chief-research/<base>.chiefManagedSha`, in the repository config. A ref counts as Chief's only when its SHA equals that record. Reason: the record is the only proof of ownership the server has.
- `pointResearchBase` skips a `chief-research/<base>` that a worktree has checked out or is rebasing on. Reason: a move would change that worktree's HEAD and leave its files at the old commit.
- `pointResearchBase` moves the ref with `git update-ref`, and the old value is the SHA that it read. Reason: git refuses the write when another writer moved the ref after the check.
- A second call with origin unchanged leaves the same SHA. Reason: a repeat call has no effect.
- `pointResearchBase` writes only the fetch's remote-tracking ref `refs/remotes/origin/<base>` and `FETCH_HEAD`, the research ref `refs/heads/chief-research/<base>`, and the owner record `branch.chief-research/<base>.chiefManagedSha` in the repository config. Reason: a fetch writes its ref and `FETCH_HEAD` as Git does, and the owner record is config, not a ref.
- `pointResearchBase` never changes HEAD, the index, a working tree, a worktree's HEAD, the local `<base>`, or any other ref. Reason: Chief's checkout may hold work that belongs to the user.
- `pointResearchBase` never pushes. Reason: the sync moves refs only.
- A warning line keeps the SHA it names. The branch name is clipped to 80 characters, and the reason is clipped to the space that is left. Reason: the owner must see which commit the Researcher reads.

### Deadlines

- One freshness call has one absolute deadline of 30 s.
- Each read-only SDK lookup runs under `min(5 s, time left)`. A stage with no time left does not start. Reason: one slow lookup must not use the whole budget.
- `gitWithin` bounds each git command. The server awaits each git command until its child process exits.
- No `bounded` or `Promise.race` wraps code that reaches git. Reason: `bounded` abandons the losing call and does not cancel it.
- When `freshenChiefCheckout` returns, no git command that it started is running and none can start later. Reason: the reader must see the final state of the checkout.
- An abandoned SDK lookup has no continuation into git. Reason: the caller already moved on through a rejection.

### Stamp

- `reportStamp` never throws and has no outer deadline wrapper. Reason: a slow `ls-remote` must not remove the local SHA.
- Once `rev-parse HEAD` succeeds, the alert and the report file carry `Read at <sha>`. This holds when `ls-remote` fails or passes the shared 12 s deadline.
- The report intake commits the report state, the sequence number, and the pending alert before the stamp starts. Reason: the required result must not depend on optional enrichment.
- The stamp never changes the report state, the sequence number, or the saved files.
- The stamp line is a required line in `fixedCost` of `reportAlert`. Reason: a long result must not push it out of the alert.
- The stamp adds no database column. Reason: the stamp lives in the alert text and the report file.
- `reportStamp` compares against the reader's recorded branch when it has one, else the environment default branch. Reason: a branch reader's answer concerns the branch it read.

## Trade-offs

- The stamp is taken at report time, not at spawn time. It does not prove what the reader saw earlier in the run.
- "Moved" means a different SHA. It does not mean ancestry or chronology.
- Every Researcher gets a new worktree, so each research run adds one. See [the decision](../decisions/2026-12-12-researcher-fresh-origin-worktree.md).
- Each base ever researched keeps one `chief-research/<base>` local ref and one owner record in the repository config.
- A user branch named `chief-research/<base>` makes the run take the warning fallback. It is never moved.
- Chief's cleanup does not remove a Researcher's worktree, because Researcher rows are never cleanup-eligible.
- Origin is the source of truth for a task branch. The local ref is plumbing that the server moves before each new worktree.
- A task branch sync may add up to 30 s to a spawn call on a slow network.
- A local ref with file changes that origin lacks stays where it is. A new worktree on that branch then starts from that ref.
- The worktree check and the ref write are two git calls. A worktree that checks out the branch between them is not refused.
- Planner worktrees in projects whose default is a worktree are not fast-forwarded. Only the stamp covers them.
- Path comparison is by string, with no realpath step. A symlinked path that differs as a string reads as a separate checkout. The planner call stays silent, as before this change.
- A concurrent second `chief_research` or `chief_plan` call meets git's own lock. It becomes an ordinary skip warning.
- The fast-forward may add up to about 30 s to a spawn call on a slow network. A normal fetch takes 1 to 2 s.
- The stamp may add up to about 12 s before the full alert. The reporter's `chief_report` call waits for it.
- A checkout switch by Chief during a run makes the stamp show the switched HEAD.
- The merge may still hit its own 10 s git timeout on a very large checkout.

## Out of Scope

- No cleanup of Researcher worktrees or `chief-research/*` refs.
- No fast-forward of worker, reviewer, or advisor environments.
- No `origin/HEAD`, `main`, or `master` fallback when the environment has no `defaultBranch`.
- No task branch sync for a `reuse` environment. Reason: the worker's `git merge --ff-only` step covers a reused worktree.
- No change to the `chief_report` schema.
