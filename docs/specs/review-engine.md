# Review Engine

## Purpose

The review engine decides how a Chief-managed worker reviewer forms its verdict for review targets pinned to a pull request head. The reviewer reads the code itself. The gate's first reviewer launch may also spawn up to four lens helpers, one per review area (UX, Code Simplicity, Edge Cases, Security).

## Domain Terms

- **Target**: one worker that a review covers. A target is pinned when the gate reads its head commit: the pull request head, else the branch head on origin. Otherwise it is not pinned.
- **Target line**: one line of a plan review subject. It covers one pull request (pinned targets) or one branch (unpinned targets), and names every worker of that group.
- **Review gate**: the one review of a plan (or of an unplanned task). It holds one reviewer, and its targets stay pinned. Its fix runs join it when needed. See Review Gate.
- **Fix run**: a fresh worker that a gate admits after a `fix` decision. One fix run exists for each fix chain with routed findings. It replaces its chain target, fixes that branch's findings and is the last repair of its chain.
- **Fix chain**: one target per distinct branch that can carry a fix run. A gate is independent when its plan has no `stackOn` wave. An independent gate has one chain for each branch, the first non-writer target of that branch. Any other gate has one chain, its first target. An unplanned gate is never independent. See Fix Run.
- **Finding routing**: the rule that gives each blocking code finding to one fix chain. A finding whose message starts with `[<branch>] ` goes to the chain of that branch. Any other finding goes to the first chain. See Fix Run.
- **Chain gate**: the newest gate that a row on a worker's `replaces:` chain belongs to, planned or unplanned. It is open while some target is not complete, and closed when every target is complete.
- **Completed worker**: an unplanned worker that belongs to a closed gate. It gets no second review. See Chain gate.
- **Docs repair**: a Spec Writer that replaces a row to fix the docs findings of a gate. See Docs Repair.
- **Repair tip**: the newest live Spec Writer of an unplanned gate that no other writer replaces and that is not a gate target. A later docs round replaces it. See Docs Repair.
- **Gate decision**: the state that `gateDecision` returns for a gate: start, restart, wait, fix, docsRepair, escalate or pass.
- **Accepted gap**: a verification gap that Chief accepted before the review and passed in `acceptedGaps`.
- **Lens**: one review area with a rules file in `src/prompts/lenses/`. The lenses are UX, Code Simplicity, Edge Cases and Security.
- **Review helper**: a plain BB child thread named `Review helper: <Lens>`. It reviews one lens for the reviewer. It has no managed row.
- **Reviewer storage**: `$BB_THREAD_STORAGE` of the reviewer thread.
- **Attempt folder**: `<BB data dir>/chief/<projectId>/<worker id>/review-<report number>/<attempt id>/`, Chief's data folder for the reviewed worker, on the host the reviewer runs on. The attempt id is a fresh 8-character id for each review start, so a repeat review never reads another attempt's files. The code writes `review-context.md` and the lens helper files here before the reviewer is spawned. The prompt and the lens section name the absolute paths, as that host returned them.

## Ownership and Entry Points

| Entry point | File | Role |
| --- | --- | --- |
| `loadLenses()` | `src/review/lenses.ts` | Returns the lenses whose rules file is readable, in fixed order. |
| `helperPrompt({targets, context, slice, lens, offered})` | `src/review/lenses.ts` | Returns the content of one lens-only helper file. Its header comes from `src/prompts/review/helper-header.md`. `slice` says whether the impact slice section exists, which adds the slice rule. |
| `lensSection(lenses, dir, execution, cmd, permissionMode)` | `src/review/lenses.ts` | Returns the prompt lines under `## Review helpers`. Each entry of `lenses` has `id`, `name` and `text`, the rules file content. Its text comes from `src/prompts/review/helper-rules.md`. Code fills one line per lens with its Scope and Not counted bullets, the lens ids and the spawn lines from `cmd.spawnHelper`, which gets `permissionMode`. |
| `lensPicks(result)` | `src/review/lenses.ts` | Returns the helper and reviewer picks parsed from a result's `Lenses:` lines, or null without that line. It ignores a leading `-` or `*` bullet and `**` bold markup. It is pure. |
| `permissionModeFor(chiefThreadId, hostId, projectId, providerId, chiefMode?)` | `src/runtime/settings.ts` | Returns Chief's thread permission mode when the resolved provider declares it, else null. A passed `chiefMode` snapshot replaces the read. The planner, the Researcher and the review engine all use it. |
| `modelFlags(execution)` | `src/host/bb.ts` | Returns the `--provider` and `--model` flags of a model pick. |
| `reviewContext(input)` | `src/review/reviewStart.ts` | Returns the context text. It is a pure function. |
| `computeImpactSlice` | `src/review/impactSlice.ts` | Returns the impact slice, the changed paths (`changed`) and the docs history (`docsHistory`). |
| `reviewParams` | `src/tools/review.ts` | Defines the `chief_review` inputs, `focus` and `acceptedGaps` included. |
| `startReview` | `src/review/reviewStart.ts` | Opens or joins the review gate, pins its targets, re-pins them on each later launch, and launches the missing side or the re-review. On the gate's first reviewer launch it writes the lens helper files and appends the lens section. |
| `gateDecision(gate)` | `src/plan/planProgress.ts` | Returns the gate decision from the gate row, its rows, its fix chains and the reviewer verdict. It is pure. |
| `fixChains(gate, row, independent)`, `routeFindings(findings, chains)` | `src/plan/planProgress.ts` | `fixChains` returns the fix chains of a gate. `routeFindings` maps each blocking code finding to one chain, by its branch tag. Both are pure. |
| `chainGate(threadId)` | `src/runtime/nextAction.ts` | Returns the newest gate on the row's `replaces:` chain, planned or unplanned. It only reads. |
| `gateOf(row)`, `gateLine(gate, decision)` | `src/runtime/nextAction.ts` | `gateOf` returns the gate, its decision and its fix chains for a row: its own gate, else the open unplanned chain gate. `gateLine` renders the gate's next call, one `chief_delegate` for each fix run that is due. |
| `fixAdmission`, `docsRepairGate` | `src/runtime/delegation.ts` | `fixAdmission` admits one fix run for each fix chain and the docs repair of a gate, and refuses every other second repair. `docsRepairGate` names the unplanned gate whose docs repair a row is. |
| `completionRefusal` | `src/runtime/completion.ts` | Refuses `chief_complete` unless the row's gate decision is `pass`. |
| `review_gates` | `src/db/migrations.ts` | Stores one row for each gate: its key, its pinned targets, its reviewer id and its `fixers` map from branch to fix run id. `fixer_thread_id` is legacy. The tester and corrector columns are legacy. |
| `setGateFixer(gateKey, branch, threadId)` | `src/db/threadStore.ts` | Adds one branch's fix run to `fixers` inside a batch. It keeps the other branches' entries. |

`startBranchReview`, a replacement reviewer and the advisory re-review write no helper file and use no helpers.

## Plain Review (baseline)

This section describes the behaviour of the code at commit 6638ef5, before the review helpers. The gate's first reviewer launch keeps it, except for the lens helpers in Review Helpers.

Code paths: `reviewerPrompt` and `reviewBrief` in `src/review/reviewBrief.ts`; `startReview`, `startBranchReview` in `src/review/reviewStart.ts`. `REVIEW_ONLY` in `src/core/roles.ts`. The `bb.settings.define` block and the `createReviewStart` call in `server.ts`. `checkReport` in `src/report/reportIntake.ts` and `reportFinding` in `server.ts`, for the finding limits only.

### Reviewer prompt

`reviewerPrompt` builds one prompt for a worker's reviewer and for a branch reviewer. It holds the read-only rule, the evidence and guideline rules and the review checks. The reviewer loads no skill. The rules are the text of `src/prompts/review/reviewer-rules.md`, which code fills. Its gate line and the docs-ownership policy are conditional blocks (see Conditional blocks). The evidence rules and the guideline-file rule come from `src/prompts/review/evidence-rules.md` and `src/prompts/review/guideline-rule.md`. The helper files use the same two fragments, so the text stays in one place. Code picks its conditional parts: `native-design.md` when `feature` is true, with its two reshape fragments when `reshape` is true, and `reviewer-context-file.md` when the brief has a context file. The reviewer and helper template files are required: code reads them at import, and a missing one stops plugin load. The per-run `## This review` part stays in code.

The gate rule (`src/prompts/review/gate-rule.md`) is a conditional block. `reviewBrief` renders it on every gate review, and `branchReviewBrief` never renders it. Reason: a branch review has no gate and no fix run.

The docs-ownership policy (`src/prompts/review/docs-ownership.md`: the `Chief-Spec-Writer` trailer check, the Adopted docs commits exception and the repair by a Spec Writer) is part of the `## Docs ownership` block. It renders under that block's condition only. Reason: the policy applies only with that block.

`reviewBrief` supplies the conditional `## Docs ownership` block, placed after the writers line, and the per-run context. With a context file path, it renders the read-in-full instruction at that concrete path: ``Read `<path>` in full before reviewing.`` With no path, it inlines the context under `## review-context.md`.

- Invariant rules come first. Reason: the prefix caches.
- The first rule is `REVIEW_ONLY`: the reviewer does not create, modify, delete, commit, or push tracked files. A repair goes back to the worker.
- The read rule says: review by reading the code. The reviewer never runs builds, linters, typecheckers, or tests. Reason: the worker owns the lint, build, Verify and test evidence.
- A missing regression test for a bug fix, or for a contract that names a test, is a blocking finding (missing verification evidence). Any other missing test is a nit. The test audit covers the tests in the diff. Reason: the worker writes the tests, so the reviewer checks that they exist where a contract needs them. A finding about prose-wording tests in a doc text goes against the worker.
- The prompt then lists the evidence rules, the do-not-report list, the guideline-file rule, and the rules for classifying findings. The verdict is `request_changes` only when a blocking finding exists.
- The gate rule, the native-design check and `## Docs ownership` are conditional blocks. See Conditional blocks.
- Each rule appears once in the prompt. Reason: a repeated rule adds length and can drift.
- Every per-run line sits under the heading `## This review`: the subject, the line that names the Chief thread for `chief_report`, an optional focus, and the provenance lines.
- When Chief passes `acceptedGaps`, the prompt adds `## Accepted gaps (Manual Verification)` after the focus line. It holds the text and this rule: the reviewer lists each gap under Manual Verification and never makes a finding of a listed gap alone. Without `acceptedGaps`, the prompt is unchanged.
- A pinned review says: inspect the pinned pull request commit. An unpinned review says: inspect the worktree and the evidence.

### Brief

`reviewBrief` returns `{prompt, context, targets, helperContext, helperSlice}`. It reads nothing else.

- A single pinned review with a pull request names the pull request and its pinned head. A single pinned review without a pull request names only its branch and its pinned head. The three pinned forms are the single pull request, the single branch-only review and the grouped plan line. Each pinned form fetches the base, then the branch: `git fetch origin <base> <branch> && git checkout --detach <sha>`. Reason: the diff runs against origin/<base>, and a stale or missing base gave a wrong diff on stacked or rebased PRs.
- A plan review (more than one target) says: give one verdict for all targets, and name the branch of each finding.
- A plan review has one target line for each pull request. Each line names the pull request, branch, base, one pinned sha and one scope, then lists every worker of that pull request with its kind. Reason: one pull request at one commit has one diff scope.
- The kinds are `worker`, `designer`, `Spec Writer` and `side-lane Spec Writer`.
- Targets without a readable head have one line for each branch. The line says the pull request is not pinned. Its verdict binds to the report number of each worker.
- The subject header counts target lines: `N pull requests` when all are pinned, `N branches` when none is, and `N pull requests and M branches without a pinned pull request` for a mix. It never calls an unpinned group a pull request.
- The context holds the worker brief, the recorded commands, the report pointers, the earlier workers, the previous review, the plan files, the waivers, the impact slice, and the guideline files.
- Each target report in the context has up to two excerpts: its `Deviations from plan` and `Automated Verification` sections, each at most 1,500 characters. A missing section renders nothing. The full report path stays after the excerpts.
- The prompt inlines the contracts and the `## Success criteria` of each reviewed wave. Criteria are clipped at 2,000 characters per wave. Reason: the reviewer checks the criteria without opening the plan file.
- Each plan wave stores its criteria at intake: the `Success criteria` section, else its Automated and Manual Verification sections, else none. `criteriaOf` in `src/report/reportIntake.ts` builds them, and `PlanWave.criteria` in `src/plan/waveSchedule.ts` holds them. Plans stored before this change have none.
- A wave without stored criteria is named in the prompt. The reviewer reads only that wave's Success criteria section.
- The reviewer reads the context file in full. It opens a full worker report or a plan wave file only when a finding needs its text. Reason: the context holds the evidence that a review normally needs.
- Before it files a scope-drift finding, the reviewer reads that wave's plan file to confirm it. Reason: the reviewer no longer reads every plan wave up front.
- For a pinned pull request, the pull request description stays the reviewer's brief. Reason: the pull request names the change under review.
- `targets` holds the target lines without fetch or checkout steps.
- `helperContext` holds only the `## Impact slice` and `## Guideline files` sections. It is empty when neither exists.
- `helperSlice` is true when the `## Impact slice` section exists, including a slice whose entries are all skipped. The helper file then gets the slice rule after its guideline rule.
- The reviewer prompt adds the slice rule only when a slice has entries. Reason: not stated in the code.
- The prompt has no `## Context` list.
- When the context is not empty and its file is written, `reviewBrief` renders the read-in-full instruction at the absolute path of `review-context.md`. The prompt has no wait rule.
- When the context file is not written, the prompt ends with `## review-context.md` and the context inline.
- An empty context writes no file, names no path and renders no read-in-full policy.
- The worker-reported contract rule renders only when the prompt lists contract items.

### Conditional blocks

`startReview` computes four flags. Each flag decides whether one block renders. A block that renders keeps its base wording, with the exception that the native-design check has two forms.

| Block | Renders when | Reason |
| --- | --- | --- |
| Gate rule | A gate review (`reviewBrief`). Never for a branch review. | A branch review has no gate and no fix run. |
| Native-design check | A reviewed implementation wave has `feature` not false. Also for an unplanned worker review, a branch review, and a legacy wave without the `feature` key. | The check judges new behaviour only. |
| Reshape sentences of the native-design check | A reviewed wave has `reshape` true, or a reviewed implementation wave lacks the `feature` key. Never for an unplanned worker review or a branch review. | Only a reshape wave judges the feature and its reshape together. |
| `## Docs ownership` | A reviewed target range has a docs/ commit, the net diff touches docs/, a spec gate or a Spec Writer exists, or the docs history is unknown. Never for a branch review. | The rule is per commit, so a net diff cannot show that it does not apply. |

- Without the reshape sentences, the native-design check loses two parts: the parenthesis `(a reshape wave's contracts do)` and the last sentence about judging a reshape commit with its feature.
- A reviewed wave is an implementation wave when it is not `design`.
- Unknown paths or unknown history keep the block. Reason: a failed lookup must never remove a rule.

### Contract items the reviewer cannot check

A contract item is worker-reported when the reviewer cannot check it at the pinned commit. Three kinds exist: an unresolved `<…>` placeholder, a fact about the worker's process, and a command that needs another repository's checkout.

- The reviewer confirms the item from the worker's report and marks it worker-reported.
- The item is unmet only when the report or the code contradicts it.
- Planner guidance forbids such items. Reason: an item that nobody can check forces a false approve or a false reject.

### Known gaps

Chief decides every known verification gap before the review. The reviewer never rules on one.

- `focus` says what to check. It never asks the reviewer to judge whether a gap blocks.
- `acceptedGaps` holds the gaps that Chief accepts, with the reason. It has at most 1,000 characters. It works for worker, pull request and branch targets.
- Reason: the reviewer may not run tests, so only Chief can accept a gap.

### Impact slice

`computeImpactSlice` returns the impact slice of one target. It runs two Git listings right after it finds the merge base. Every success path carries both values, the early return for no symbols included. The slice lines, entries, guidelines and budgets stay the same.

| Field | Source | Failed lookup |
| --- | --- | --- |
| `changed` | `git diff --name-only -z --no-renames <merge-base> <sha>`, split on the null byte. It lists text, binary and mode-only changes as raw paths. | `null` |
| `docsHistory` | `git log --no-merges -n 1 <merge-base>..<sha> -- docs/` prints a commit. | `null` |

Each lookup has its own failure handling, and a failure leaves the rest of the slice unchanged. Reason: the conditional blocks need the full path list and the full commit history, not the text diff.

### Base of the impact slice

The review start chooses the base ref of the slice for each target without a pinned head.

- A stacked or branch-based plan wave compares against `origin/<plan base>`. Reason: the chain builds on that base, not on the default branch.
- When the plan base is unresolved, the slice is skipped with the reason `stack base unresolved: <reason>`. Reason: the slice never falls back to the default branch.
- An unstacked plan wave and unplanned work compare against `origin/HEAD`, as before.
- A target with a pinned head compares against `origin/<head.base>`, as before.
- The plan base is defined in [plan-chains.md](plan-chains.md) under Stacked Chain Base.

### Starting a review

`startReview` opens the review gate of a worker, or joins it. The gate is described in Review Gate. A review of a plan covers every target of the gate.

1. It checks the worker and the Chief that owns it. A second call for the same gate joins the first call.
2. It loads the gate, or opens it in one batch. It pins each target: the pull request head, else the branch head from `git ls-remote origin refs/heads/<branch>`. All targets of one pull request share one pinned head. On an existing gate, each launch re-pins the targets first, and a pin error refuses the call before any launch. The gate key of an unplanned worker follows Chain gate.
3. It checks the builder environment. The tree must be clean, and the pinned commit must contain the builder HEAD. A failed check refuses the call and names the target and the recovery. It never falls back to a mutable checkout.
   - A builder checkout that is not on the plugin host refuses the call before the gate opens. The plugin cannot prove its clean tree or its pushed HEAD there, so it never treats the checkout as clean. The refusal names the worker and one recovery: move the checkout to the plugin host, so the plugin can read its clean tree and HEAD. Then call `chief_review` again. Commit and push on the remote host alone does not satisfy it, because the plugin still cannot read that checkout.
   - Reason: a gate on an older origin commit would review code that the builder does not hold. Refusing first keeps the pin honest.
4. It launches the reviewer when the gate has none or its reviewer failed or blocked, or one advisory re-review (see Re-review). With a live reviewer on an existing gate, it starts nothing. A failed reviewer launch throws, with a retry hint.
   - When it starts nothing and the gate's reviewer is busy on its live BB thread, the reply names that reviewer and says nothing started.
   - When it starts nothing and the reviewer is not busy, the reply is the gate's next executable call (`gateLine`). It never says that the reviewer runs. Reason: a finished reviewer that the reply names as running gives Chief no next step.
   - When that reviewer ended its turn without a `chief_report`, the reply is the no-report recovery: inspect it, then `chief_continue` it for its report. Reason: an ended turn never sends the report it owes, so waiting on it stalls the review.
5. It reads the impact slices. They never refuse a review. Each success carries the changed paths and the docs history.
6. It writes `review-context.md` to the attempt folder, before the launch. It makes 3 attempts with 1 s then 2 s of backoff. The file content is the context plus a newline. An empty context writes no file. The gate's first reviewer launch also writes its lens helper files there, see Review Helpers.
7. It builds the brief and launches the reviewer in a fresh managed worktree on the pinned commit. The prompt names the absolute path that the write returned.
8. When all 3 attempts fail, it sends one Chief alert with the key `review-<report number>/<attempt id>/review-context:<worker id>`. The launch still happens, and the prompt carries the context inline under `## review-context.md`. When the alert fails, it logs the failure. The write never throws.

Reason: the reviewer cannot start before its context file exists, so the prompt needs no wait rule. A launched reviewer never has a prompt that names a context file that was not written. A builder environment can move, so the reviewer never runs in it.

### Branch review

`startBranchReview` reviews a branch or pull request that no managed worker owns.

- It refuses a branch that a live managed worker owns, and names that worker.
- It joins an existing open review of the same branch.
- It launches a reviewer on a managed worktree of the branch. It writes no context file. Its reviewer gets the permission mode of the caller's Chief, under the rule in Reviewer.
- It accepts `acceptedGaps`. It renders the native-design check without the reshape sentences. It renders no `## Docs ownership`.

### Settings

`bb.settings.define` declares the settings. The code reads them when it uses them, for example `settings.get()` for `cascadeArchive` at spawn. `createReviewStart` receives its dependencies from `server.ts`.

The settings `reviewEngine` and `prAgentDir` are retired. No code reads them, and a stored value changes no review output. Reason: pr-agent is removed, see [Review lens helpers replace pr-agent](../decisions/2026-12-02-review-lens-helpers.md).

### Finding limits

A reviewer's ready report carries `findings`. Each finding has `file` (1 to 300 characters), `message` (1 to 1000), `severity` (`blocking` or `nit`), an optional `line` (integer, 1 or more), and an optional `fix` (at most 1000). A report has at most 40 findings. `request_changes` needs at least one blocking finding. `approve` allows none. Reason: Chief routes on the verdict field. A finding also has an optional `source` for a gate review with helpers: `reviewer`, or a lens id from `LENSES` (`ux`, `simplicity`, `edge-cases`, `security`). Report intake refuses any other value. Reason: the verdict file names the lens that found each finding.

The three character limits are the constants `FINDING_FILE_MAX`, `FINDING_MESSAGE_MAX` and `FINDING_FIX_MAX` in `src/reportLimits.ts`. Report intake and the reviewer prompt both read them. Reason: one value keeps the prompt and the intake in step.

## Review Helpers

The gate's first reviewer launch may spawn lens helpers. A replacement reviewer and the advisory re-review get none. Each helper reviews one lens, and the reviewer sends one report that merges all findings. Other reviews use no helpers, see Starting a review and Branch review.

### Lenses

Each lens rules file owns its Scope and its exclusions. The Scope is the `## Scope` section. The exclusions are the first bullet of the `## Do not report` section, so the helpers see them. The table summarizes each Scope and its exclusions.

| Lens | ID | Picked when, with evidence |
| --- | --- | --- |
| UX | `ux` | A changed `file:line` in the Scope: user-visible flows the diff changes, such as screens, user-facing text, CLI output and error messages. Agent prompts, briefs, agent alert text, tests, docs, benchmark output and logs do not count. |
| Code Simplicity | `simplicity` | A changed `file:line` in the Scope: the structure of the code the diff adds or changes, including a structural rewrite of existing code. Generated code, lock files, fixtures and deleted code do not count. |
| Edge Cases | `edge-cases` | A changed `file:line` in the Scope: inputs and states that the diff makes reachable, such as a replaced parser branch. A rename, a move or a pure refactor with no new branch does not count. |
| Security | `security` | A changed `file:line` in the Scope: code the diff changes that touches auth, secrets, outside input, shell commands, file paths, network or permissions. A path or command built only from constants or trusted config, and test fixtures or temp files in the task folder, do not count. |

The reviewer picks a lens only with evidence: at least one changed `file:line` inside that lens's Scope and not in its Not counted list. Before it picks, the reviewer reads the Scope and Not counted line of each offered lens under `## Review helpers`. It reads no helper file to pick. Reason: helpers never saw the exclusions, and the reviewer read four full files to read four Scope lines. The reviewer reads the changed code before it picks, because `--stat` is not enough. The reviewer picks no lens for a docs-only, test-only or config-only change, or for a diff under about 50 changed lines. There is no count cap beyond one helper per lens, so a review has at most four helpers. The reviewer checks a lens itself only when the lens's in-scope changed lines, after the exclusions, total under about 40. From about 40 in-scope lines, it spawns that lens's helper. Its reviewer line gives the in-scope line count. Reason: a bar with no number let reviewers keep nearly every lens.

Each rules file `src/prompts/lenses/<id>.md` has four headings in this order: Scope, Check, Owned by others and Do not report. The code reads the files at review start from `dist/prompts/lenses/`, then from `src/prompts/lenses/`. The build copies the whole `src/prompts/` folder. A lens whose file cannot be read is not offered.

The Code Simplicity rules say that a smell is a nit unless a listed contract rules it out. The rules search the target's code with `git grep <pattern> <sha>`. Reason: a helper reads the pinned commit, not the shared working tree.

`Owned by others` is one ownership map, and each rules file states it from its own side. A helper drops a problem that another owner covers, even as a nit:

- Outside input across a trust boundary goes to Security. Other invalid or absent input goes to Edge Cases.
- Human-read text and output go to UX. Wrong logic behind them goes to Edge Cases or the reviewer.
- A second copy, a new abstraction or a large file goes to Code Simplicity. A bug in that code goes to Edge Cases or the reviewer.
- Races, retries, limits and time go to Edge Cases. A race that skips an auth check goes to Security.
- Contracts, tests, the spec gate, docs ownership and the native-design check go to the reviewer only. `helper-header.md` states this set for every helper, so no lens file restates it.

Reason: each problem has one owner, so two lenses do not report the same problem.

### Flow

1. The reviewer fetches every pinned commit and base ref that the review names. It checks out the pinned head and reads the diff. Reason: helpers skip the brief's fetch and checkout steps, so the reviewer makes every ref available first.
2. The reviewer picks lenses by the rules above.
3. The reviewer spawns one helper for each picked lens with about 40 or more in-scope changed lines, titled `Review helper: <Lens>`. It keeps a picked lens under about 40 lines for itself. The spawn line comes from `ReviewHost.commands.spawnHelper`. It uses `--parent-notifications off`, the reviewer as lifecycle owner, and an independent draw from the Reviewer model pool (`pickPoolModels`, else the reviewer's execution when no pool draw is wired) via `modelFlags` from `src/host/bb.ts`. It adds `--permission-mode <mode>` when that helper's resolved provider declares Chief's permission mode (checked against a single `chiefMode` snapshot per launch). A spawn that fails or returns no id fails that lens. A failed pool draw fails the reviewer launch and refunds its picks, with no fallback to the reviewer's model. Reason: a silent fallback hid the failure and put unrecorded picks on the reviewer's model.
4. While the helpers run, the reviewer does not review a lens that a helper owns. It always does the gate checks: contracts, success criteria, verification evidence and classification. It also checks the test audit, the bug-fix regression check, the native-design check, the spec gate, docs ownership, scope drift and stated deviations. It also checks correctness that no picked lens covers, and each lens part it kept for itself. With no helper, it does the full review. After the first spawn, it runs no git command that changes the checkout (fetch, checkout or reset) until every helper is idle, in `error` or confirmed stopped. Reason: the helpers share the checkout.
5. The reviewer waits for each helper with `bb thread wait <id> --status idle --timeout 540s`. It reads `.thread.status` from `bb thread show <id> --json`. A status of `error` fails that lens, and that helper needs no stop. Any other status that is not idle gets one more wait and one more check. A helper that is still neither idle nor `error` gets `bb thread stop <id>`, then a status check. The stop is confirmed when the status is idle or `error`. When the first check after the stop is not confirmed, the reviewer waits 10 s and checks once more.
6. The reviewer reads the last fenced `json` block of each helper result with `bb thread output <id>`. The block is valid only when it meets the finding limits of [Finding limits](#finding-limits), measured after trimming, as report intake checks them:
   - `verdict` is `approve` or `request_changes`, and `findings` has at most 40 entries.
   - Each finding has a `file` of 1 to 300 characters, a `message` of 1 to 1000 characters and a `severity` of `blocking` or `nit`.
   - Each finding has an optional `line` that is an integer of 1 or more, and an optional `fix` that is a string of at most 1000 characters.
   - `verdict` is `request_changes` if and only if a finding is blocking. `result` is a string. `regression`, when present, is a boolean.
   - With more than one line under `## Targets`, each finding's message starts with `[<branch>] `, the branch of a listed target. Reason: the reviewer cannot otherwise tell which target a finding belongs to.
   - Helpers omit an unset optional field (`line`, `fix`, `regression`) and never send null.
   A `{"blocked": …}` block, no block, or any block that breaks these rules fails that lens.
7. The reviewer reviews each failed lens itself, after every helper is idle, in `error` or confirmed stopped.
8. The reviewer uses valid helper findings as given, and does not re-check them in the code. One exception: it may drop a helper finding that directly contradicts `acceptedGaps` or an explicit trade-off in the brief or plan. It names each dropped finding and its reason in `result`, with no code re-check. Reason: helpers do not see these guardrails.
9. The reviewer merges its findings with the helper findings. Two findings merge only when target, file, line and problem all match. It never merges across targets. A merged finding is blocking if either source finding is blocking. Each finding keeps its target until the end. Each final finding carries `source`: `reviewer`, or the lens id of the helper it came from. A finding merged from the reviewer and a helper takes the helper's id. A finding merged from two helpers takes the first lens id in `LENSES` order. Helpers never send `source`.
10. When blocking findings alone exceed 40, the reviewer folds the blocking findings of one target and file into one finding that names the lines. It keeps every blocking finding, fills the rest with nits and names the dropped nit count in its result.
11. A plan review (more than one line under `## Targets`) adds the prefix `[<branch>] ` to each message once. It adds no prefix to a message that already starts with it. The prefix runs after the merge and the fold, so it applies to each final finding.
12. The reviewer checks every final finding against the limits in [Finding limits](#finding-limits). A message has 1 to 1000 characters after trimming. A file has 1 to 300. A fix has at most 1000. The reviewer shortens an over-long message or fix. The shorter text keeps the problem, the target and the severity. Reason: report intake refuses the whole report when one finding is over a limit.
13. The reviewer sends one `chief_report`. When the prompt has a `## Review helpers` section, its result starts with the `Lenses:` line (see Result).
14. After the report is accepted, the reviewer archives each helper with `bb thread archive <id>`. A failed archive appears in its final message. Cleanup archives the helpers that the reviewer leaves behind, see Invariants.

### Result

- With a `## Review helpers` section, the first line of the result is `Lenses: <names or none>: <reason>`. `Lenses: none: <reason>` means the reviewer offered lenses and picked none.
- Each picked lens then has one line: `<name>: helper (<file:line>…)` or `<name>: reviewer (<reason>; <file:line>…)`. The lens name and the word after its colon come first. Reason: the `review_lenses` event parses these lines. `lensPicks` strips a leading `-` or `*` bullet and `**` bold markup from each trimmed line before it matches. It applies this to the `Lenses:` line and to the lens lines. Reason: a bulleted or bold line still records its picks.
- Without a `## Review helpers` section, the reviewer sends the plain result format with no `Lenses:` line. That happens when no lens file is readable, or when the final successful set of helper files is empty (see Helper files). The plain prompt never asks for the line.

### Helper files

- The code writes one file `review-helper-<id>.md` for each lens that loads. It writes the files to the attempt folder before the launch.
- A file holds, in order: the header, the shared evidence rules (`src/prompts/review/evidence-rules.md`), `## Targets`, `## Lens: <name>` with the lens rules, the guideline rule (`src/prompts/review/guideline-rule.md`), the slice rule when the `## Impact slice` section exists, then the `## Impact slice` and `## Guideline files` sections when they exist.
- A file holds no reviewer prompt, worker brief, previous review, contracts, test audit, native-design check, spec gate, docs ownership, worker reports or wave files. Reason: a helper reviews one lens, not the whole change.
- The header, from `src/prompts/review/helper-header.md`, tells the helper to review only its lens. It forbids `chief_*` calls, thread spawns, file edits, commits, pushes and git commands that change the shared checkout.
- The header names the other offered lenses, not the eventual picks. Reason: the helper files are written before the reviewer picks.
- When some lens write fails, the code repeats the pass over the lenses that wrote, until one pass writes every lens it names or none is written. The final successful set is the only offered set. Each file in that set names only the other lenses of that set, and the spawn lines name only its files. A failed rewrite drops its lens from the set. The lens's file from an earlier pass, if any, stays in the attempt folder, unoffered. With no failed write, each lens gets one write and no repeat. Reason: a helper must not name a lens that has no spawn line in the final prompt.
- The header scopes the shared evidence rules. The bug-fix regression check, the test audit and worker verification are for the reviewer only, and never authorize a helper finding. Reason: the reviewer alone owns these checks.
- With more than one line under `## Targets`, the header requires each finding's message to start with the branch of its target. See the flow, step 6.
- The header tells the helper to skip the brief's `git fetch` and `git checkout` steps. The helper reads each target through explicit refs: `git diff <base>...<sha>`, `git show <sha>:<path>` and `git log <sha>`. Reason: the shared checkout holds one pinned head, so other targets are not in its working tree.
- The helper ends with a fenced `json` block with `verdict`, `findings`, `result` and optional `regression`. A blocked helper ends with a `{"blocked": …}` block instead.
- Each write uses `writeStorage` with 3 attempts. After 3 failures one Chief alert with key `review-<n>/<attempt>/review-helper-<id>:<worker>` says that the reviewer reviews the lens itself.
- A lens whose write fails is not offered. The launch still happens.
- With at least one file in the final successful set, the prompt is the plain prompt plus the `## Review helpers` section, with one spawn line for each file of that set. With none, it is the plain prompt. Files from earlier passes never decide the section. Reason: an unoffered file cannot change what the reviewer gets.

### Invariants

- A gate still holds one reviewer. Helpers have no managed row and never call `chief_*` tools. Reason: only the reviewer reports to Chief.
- The cap is four helpers, one for each lens, by prompt text. Reason: the lens rules pick one helper per lens.
- Helpers read the shared checkout and write nothing, by prompt text only. No code guard enforces this. Reason: a guard is outside this change.
- The reviewer does not change the shared checkout while a helper can run. It stops each helper and confirms the stop first. Reason: one checkout serves two agents.
- A helper in `error` status is terminal. The reviewer reviews its lens itself and sends no stop. Reason: the helper runs no more work.
- Helpers never read a target's source from the working tree. Reason: the checkout holds one pinned head.
- An unconfirmable stop is the only blocked path of the review helpers. The report names the helper id. Reason: the reviewer cannot use the checkout safely.
- The reviewer archives a helper only after `chief_report` is accepted. A failed archive never undoes the report. Reason: the required result comes before optional cleanup.
- Cleanup of a reviewer row (`cleanupStep` in `src/runtime/cleanup.ts`, archive step) archives each child titled `Review helper: …` that passes these checks. The child must have no managed row, must not be archived or deleted, and must not be busy. Its archive closure must be the child alone. The closure is the child plus every live descendant, hidden fork or lifecycle dependent that the archive would also take. A page of 100 entries in a closure list counts as not proven alone, even when each listed entry is archived. Cleanup never archives a child of another row kind. Reason: BB archives and stops a lifecycle dependent with its owner. A reviewer whose LLM skipped the archive leaked its thread, branch and storage.
  - A busy child, a child with another title, a managed child, or a child with a larger or unproven closure stays. When no child archives in the tick, the reviewer follows the live-descendant rule: the job waits 60 minutes, then ends as `kept: live descendants`. Reason: the child may still work, or a lifecycle dependent may still live.
  - A read or archive call that throws, such as the reviewer's `childSummary`, a `list`, a `get` or an `archive` call, is a failed attempt. It goes to `cleanupFail`. Each failure before the third retries on a later tick. The third ends the job as `kept: archive failed`. A throw does not enter the 60-minute wait. Reason: the failure says nothing about whether the child is idle.
  - When at least one child archives in a tick, cleanup returns with no job move and keeps `step_at`. Only this successful archive batch returns early. The next tick re-reads the children and the closure, and decides on fresh data. Reason: the archive changes the closure, so the earlier read is stale.
- Only the gate's first reviewer launch writes helper files. `startBranchReview`, a replacement reviewer and the advisory re-review write no helper file and get no `## Review helpers` section. Reason: each relaunch re-spawned up to four helpers at 50k–190k context each, and a branch review has no pinned worker.
- `reportIntake` records the lens picks as one `review_lenses` event and keeps each finding's `source`. The gate, the verdict and the approve gate are unchanged. Reason: helpers only change how the reviewer forms its verdict.

## Review Gate

The review gate is the one review of a plan. It gives one verdict for every target of the plan. For unplanned work, the gate covers one task. The gate holds one reviewer and one fix run for each fix chain. Reason: one gate gives one answer for each plan, and no review waits on a stale checkout.

### Gate identity

- A gate has the key `plan:<planner id>`, or `task:<id>` for unplanned work. The id is the first id of the task chain, or the worker id as Chain gate describes. Reason: the key names the owner of the gate without a wave.
- The gate row stores its fix runs in `fixers`, a map from branch to fix run id. `setGateFixer` adds one branch's entry inside a batch, so two runs started in one turn both stay in the map. Reason: each fix chain has its own fix run.
- `fixer_thread_id` is the legacy single fix run column. The migration only adds the `fixers` column. It backfills no rows. Reason: the read path below keeps old gates' fix run without a data copy.
- When the store reads a gate whose `fixers` is NULL and whose `fixer_thread_id` is set, it reads `fixers` as `{<first target's branch>: fixer_thread_id}`. The SQL read `GATE_FIXERS` in `src/db/threadStore.ts` does this translation. A gate with NULL `fixers` and no `fixer_thread_id` reads as `{}`. Reason: one translation serves every legacy row, so no second copy of the old format exists.
- A non-NULL `fixers` value wins over `fixer_thread_id`, which the read then ignores. Reason: a gate written after this change keeps its map.
- A gate row stores its targets: thread id, report number, branch, pull request URL and pinned head. It also stores the ids of its reviewer and fix rows. The columns `tester_thread_id` and `corrector_thread_id` are legacy. Only `gateFor` and the completion cascade read them, for old gates. Nothing writes them.
- The gate pins its targets when it opens. Each later `chief_review` that launches a reviewer (restart, re-review) re-reads every target head and rewrites only the head sha. The report number stays. Reason: a relaunched reviewer must work on the branch's current head, and the report number still detects a changed target.
- A re-pin reads the pull request head, else the origin branch tip. It runs no builder check. A pin error refuses the call before any launch.
- Gate rows have no plan wave. Wave scheduling ignores them. Reason: a gate reviewer is not an implementation wave.

### Chain gate

The chain gate links a worker to the review gate that covers its task. A chat fix and its successors share the chain of a completed target, so the chain gate tells an open gate from a closed one.

- The resolver walks the `replaces:` chain of a row, newest row first. It returns the first gate that owns a row on the chain, planned or unplanned, or none. It only reads.
- A gate is open while some target is not complete. It is closed when every target is complete.
- The key of an unplanned worker follows the first case that holds:
  1. An open unplanned chain gate: `chief_review` reuses its key and adds no target. Reason: a fix run of an open gate joins that gate.
  2. A closed or planned chain gate: `chief_review` opens a new gate with key `task:<worker id>`, and the worker is its target. Reason: a closed gate keeps its verdicts, and a planned gate has no unplanned review.
  3. No chain gate: the key is `task:<first id of the chain>`, as before.
- A completed worker gets the refusal of Opening and refusals. A closed gate is never reopened, re-pinned or reused by a later worker of its chain. Reason: the closed gate is the record of the earlier review.
- `gateOf` returns the row's own gate. Without one, it returns the chain gate when the row is unplanned and the chain gate is open. Reason: `chief_review`, `chief_complete` and the roster then resolve the same gate for a row.
- A chat fix that joins an open chain gate is not a target of that gate. Its `chief_complete` follows that gate's decision. Reason: the chat fix must not complete before the gate passes.
- A planned worker keeps the key `plan:<planner id>`. The resolver does not apply to it.

### Opening and refusals

- `chief_review (workerThreadId: W)` opens the gate, or joins it. A call with a live reviewer names it and starts nothing, except one advisory re-review. Reason: a retry must not start a second reviewer.
- A completed worker that belongs to a closed gate gets a refusal, before any re-pin or launch. The refusal names the fresh-worker route: `chief_delegate (replaces: W, kind: worker)`, then `chief_review` on the new worker. Reason: a closed gate is the record of a finished review, so a second review needs a worker with its own gate.
- The call refuses while the readiness rules of the plan refuse the wave. Those rules cover design waves, the plan's Spec Writer while it is missing or not settled, legacy Spec Writers that are not settled, and restacks.
- For unplanned work, the call refuses while the worker, or the task's newest Spec Writer, is not settled. Settled means ready, idle after a ready report, or complete, as in Pending writer in [plan-chains.md](plan-chains.md). Reason: the gate waits so that it never pins a revision before the worker and its newest Spec Writer finish publishing it.
- The call refuses when the builder tree is dirty. It also refuses when the pinned commit does not contain the builder HEAD. Reason: the review must see the code that the builder has, and the Spec Writer fold may be ahead of it.
- A refusal names the target and the recovery. The recovery is `chief_continue` of the worker to commit and push, or `chief_forge_init`. Reason: a refusal must say what Chief does next.

### Reviewer

- The reviewer always runs in a fresh managed worktree on the pinned commit of each target. It never runs in a builder environment and never reuses an earlier reviewer. Reason: a builder tree can move, and a reused tree can hold stale code.
- The reviewer does not check a re-review range. Each review covers the whole pinned change, a re-review too. A re-review also checks each previous finding. Reason: one pinned head has one scope, and a stored range can drift from it.
- `chief_review` starts no tester. Each worker writes and runs the tests of its own wave. A legacy tester row counts as a plain worker. Reason: the review gate has no test side.
- Reviewers and helpers view only image files that the reviewed diff adds or changes, plus design-tool screenshots for a designer review. A reviewer views at most 20 images, and a helper at most 5. This is a prompt rule, not enforced. Reason: one reviewer made 359 image views in one review.
- Above the cap, the agent samples the images tied to a contract, a success criterion or a candidate finding. Each image it does not view goes under Manual Verification. A helper lists it in its result.
- The gate reviewer gets Chief's thread permission mode when its resolved provider declares that mode. `permissionModeFor` in `src/runtime/settings.ts` returns the mode, and the Researcher uses the same function. Otherwise the spawn passes no mode, and bb applies the project default or `auto`. For a gate review with lens helpers, each helper draws independently from the Reviewer model pool and checks its resolved provider against Chief's single `chiefMode` snapshot. Reason: a reviewer or helper spawned with no mode does not get Chief's mode, and two reads could return different modes. A failed helper draw fails the gate reviewer launch: `chief_review` answers `Review gate <key> could not start its reviewer: <error>. Call chief_review again to retry.`
- The Reviewer role uses a weighted shuffle-bag pool stored in `chief_model_pool`. Each `(host_id, role, provider_id, model, reasoning_level)` row has `weight` and `picked`. `weight` is an integer from 1 to 10 and defaults to 1. The owner sets it per entry in Chief Settings, when the pool has 2 or more models. `setReviewerPool` in `src/rpcContract.ts` defaults a missing weight to 1. `picked` is the number of picks in the current round, minus refunds.
  At launch (`pickPoolModels` in `src/runtime/settings.ts`), unservable entries and cooling entries (`provider_cooldowns`) are filtered out.
  Each draw (`drawFromShuffleBag` in `src/core/modelPool.ts`) chooses a healthy entry with probability proportional to its remaining picks, `max(0, weight - picked)`.
  The draw reads `weight` and `picked` of each entry from one transaction snapshot in `pickPoolModels`. The catalog check only decides eligibility.
  When no healthy entry has picks left, the draw resets `picked = 0` across the pool. An entry with weight N gets N picks per round, while the weights and the eligible set stay unchanged for that round.
  Lowering an entry's weight below its `picked` count exhausts the entry: its remaining picks are 0 until the round resets.
  When every weight is 1, the pool picks exactly as the earlier equal-share pool did.
  A reviewer launch that throws after its draw refunds every pick it drew, the reviewer's and its lens helpers'. `launchReviewer` and `startBranchReview` in `src/review/reviewStart.ts` do this. `refundPoolModels` in `src/runtime/settings.ts` decrements `picked` by one for each refunded pick, on the drawn row's stored key, in one transaction. Reason: a pick counts only for a launch that went through, and the draw stays atomic, so concurrent Chiefs never draw from stale counts.
  A refund after a round reset takes the drawn row's `picked` to -1 when no other draw hit that row. That row then gets one extra pick in the new round, so the long-run ratio stays exact without a round counter. A refund for a row removed from the pool changes nothing. A pick is refunded at most once. Decision: [Refund pool picks with credit](../decisions/2026-12-08-pool-refund-with-credit.md).
  `managedSpawn.prepare` in `src/research/managedSpawn.ts` draws the model after the section and rules warm-up, so a failure there takes no pick.
  If every servable entry is cooling down, `chief_review` refuses with the earliest reset time. If every entry is unservable on the host, it falls back to BB's project default (cooldown-checked).
  Each launch records a `review_model` activity event in `chief_events` (surfaced by `chief_inspect` and included in `chief_review` replies).
  Reason: the owner can give a stronger or cheaper model a bigger share without listing it twice, which the primary key forbids.

### Re-review

- Chief starts the advisory re-review only when it decides one is needed. No rule or alert prompts it. Reason: the ready fix run already passes the gate, and automatic re-reviews were the main source of repeated reviews per task.
- A re-review is one advisory reviewer run. It covers all targets of the gate. `chief_review` starts it when all of these hold: the gate reviewer's verdict is `request_changes`; every required fix run exists, and every fix run of the gate is ready or complete; and exactly one distinct reviewer has a verdict on the gate's targets since the gate opened. Reason: a re-review checks the finished fixes, and the gate allows one. A missing required run would leave a branch unfixed, so the re-review waits for it.
- The re-reviewer runs on the targets' fresh pins. Its brief has `## The previous review (<old reviewer>)` and an instruction to check each previous finding. Reason: the fix must be checked against the findings it claims to fix.
- A re-review verdict never starts a fix run and never blocks `pass` on code findings. A docs finding routes as in the gate decision table. Reason: the fix run's ready report already passes the gate, so the re-review cannot reopen it.
- A pending or failed re-review never holds a passing gate. Reason: the re-review is advisory.
- While the re-reviewer runs, `chief_review` starts nothing. After it reports any verdict, no further `chief_review` starts a reviewer. A reviewer that ends without a verdict does not count. Reason: one gate gets at most one re-review, and no third reviewer starts.

### Delegation while the gate is open

- A gate target cannot be replaced with `replaces:` while the gate is open, except by the gate's fix run or by a docs repair. The refusal names the fix chain's target as `replaces: <chain target>`. Reason: fixes go through the gate, so a second row must not take over the pinned target.
- A gate fix run keeps its chain target live. Reason: the target completes with the gate.
- A docs repair that replaces a gate target keeps that target live too. Reason: the target completes only through its gate.

### Completion

- `chief_complete` on a gate target succeeds only when `gateDecision` returns `pass`. Reason: an approve on a stale head is not evidence for the current head.
- An approve does not complete a target alone. Reason: the approve must come from this gate, and the tests must pass.
- A pass stamps `cleanup_approved_at` on the target and on the gate actors. Reason: cleanup needs proof of a pass.
- `skipReview` completes a row without the gate. It never stamps `cleanup_approved_at`. Reason: a skipped review is not a pass.
- `override` completes a row without the gate. It never stamps `cleanup_approved_at`. The note reads `Completed without the review gate: <reason>`. Reason: an override is Chief's decision, not a review result.
- An implementation-lane Spec Writer completes when its `replaces:` chain reaches a gate target whose gate passed. The chain may pass through the gate's fix run. The gate's pass line names it. It needs no hand-off worker and no override. Reason: the existing passed gate covers this repair path, and an unnecessary hand-off worker would have no gate.
- When an open gate covers the writer (`gateOf`) and has not passed, `chief_complete` refuses with that gate's line and next call (`markComplete` in src/runtime/completion.ts). It does not refuse with the hand-off worker route. Reason: on a gate, the hand-off worker route was refused, because the target holds the branch.

### Gate decision

`gateDecision` reads the gate row, its rows, and the newest reviewer verdict with its findings. It reads no tester, corrector or test field. It returns the first state that matches. A finding is a docs finding when its file starts with `docs/`. Other findings are code findings. A legacy gate that has a tester or corrector gets the same decision as one without them.

| Order | Condition | Decision | Next action |
| --- | --- | --- | --- |
| 1 | No gate exists. | `start` | `chief_review (workerThreadId: W)`, when the readiness rules pass. Otherwise the existing block. |
| 2 | A target's report number differs from its pinned number. | `escalate` | Names the target. The verdict no longer covers it. |
| 3 | The reviewer is missing, failed, blocked, archived or deleted. | `restart` | `chief_review (workerThreadId: W)` again starts the reviewer. |
| 4 | The reviewer is not ready and not complete. | `wait` | Names the reviewer. |
| 5 | A live fix run is blocked. | `escalate` | Names the blocker. A blocked run may get `chief_continue` first. |
| 6 | A live fix run failed. | `escalate` | Names the failed run. `chief_continue` it, or escalate. |
| 7 | On an independent plan, a blocking code finding is tagged with a target branch that has no fix chain. | `escalate` | Names the finding. The gate has no code fix run for its branch. |
| 8 | The reviewer reported, and a blocking code finding routes to a fix chain with no live fix run. | `fix` | `chief_delegate (replaces: <chain target>, kind: worker)` for each listed branch, all in one turn. When a fix run never reported, `replaces: <fix run>`. |
| 9 | A live fix run is not ready and not complete. | `wait` | Names the busy run. |
| 10 | No docs finding exists, or the docs are settled (see Rules). | `pass` | Completion is allowed. |
| 11 | Docs findings exist, and the current docs repair is blocked or failed. | `escalate` | Names the repair. Blocked: its blocker, and `chief_continue (threadId: <repair>)` answers it in place, or escalate. Failed: `chief_continue (threadId: <repair>)` continues it in place, or escalate. The blocked repair already reported, and a failed repair never reports, so waiting would stall. |
| 12 | Docs findings exist, and the current docs repair is still working. | `wait` | Names the repair. Still working means not settled, not archived or deleted, not blocked and not failed. |
| 13 | Docs findings exist, and the gate has two or more Spec Writers. | `escalate` | Names each writer and `chief_delegate (replaces: <that writer>, kind: spec-writer)`. Chief checks every repair, then completes with `override`. |
| 14 | Docs findings exist, the docs are not settled, and the gate has one or no Spec Writer. | `docsRepair` | `chief_delegate (replaces: <repair row>, kind: spec-writer)`. On a planned gate the repair row is its first Spec Writer target, else `escalate`. On an unplanned gate it is the repair tip, else the ready fix run, else the first Spec Writer target, else the first target. An unplanned gate with a complete fix run and no repair tip gives `escalate`. |

Rules:

- A target whose current report number differs from its pinned number gives `escalate`. The text names the target and says that it changed after the gate pinned it. Reason: the verdict no longer covers the target.
- A docs finding routes only to a Spec Writer repair or to escalation. Reason: only a Spec Writer changes docs.
- A gate with two or more Spec Writers escalates a blocking docs finding when no repair exists after the verdict. The text names each writer and the call `chief_delegate (replaces: <that writer>, kind: spec-writer)`. Such a gate never passes on its own: Chief checks every repair, then completes the targets with `override`. Reason: a finding names no owner, so the plugin picks no writer and cannot prove that each finding has a repair.
- A `docsRepair` is refused while the fix run is busy. Reason: one writable owner holds the gate at a time.
- An unplanned gate with docs findings and no Spec Writer gives `docsRepair`, not `escalate`. Reason: docs findings need a repair route, and an unplanned gate has no side-lane writer.
- A `pass` needs docs settled. Docs are settled when no docs finding exists. With one Spec Writer, docs are also settled when a repair was created after the verdict and every current repair is settled. With two or more Spec Writers, a repair never settles the docs: Chief completes the gate with `override`. A current repair is one that no later repair replaces. An approve, or a `request_changes` whose only blocking findings are docs, can pass when those docs are settled. Reason: the decision reads the reviewer verdict and the docs state together. The plugin cannot assign findings to writers when two or more exist.
- Fix-chain rows apply to each chain in this order. A blocked or failed fix run gives `escalate`. A chain with routed findings and no live fix run gives `fix`, and lists each such branch. An unfinished fix run gives `wait`. Reason: a finding of one branch must not wait on another branch's fix run.
- When every fix run of the gate is ready or complete, with docs settled, the gate gives `pass`. No test field decides. Reason: each fix run ran the tests on its fixed code, so the old findings no longer decide.
- A fix run that fails gives `escalate`. A fix run that never reported gives `fix` again. Reason: a failed run keeps its evidence, and a fresh row would lose it.
- The fix-run rows ignore a fix run that never reported. Reason: a fix run that stopped before it reported is absent, so its replacement takes the slot.

### Fix Run

A `fix` decision admits one fix run for code findings on each fix chain. A chain has no second fix run, and the gate has no rejection ladder. The only other repair route is the docs repair (see Docs Repair). Reason: each fix run is the last word of its chain, and a loop of fixes would never end.

- A fix chain is one target per distinct branch that can carry a fix run. An independent gate has one chain for each branch: its first non-writer target, in target order. Any other gate has one chain, its first target. Reason: a fix on a lower stacked branch does not reach the branches above it, so stacked and horizontal plans keep one run.
- The required fix runs come from the original verdict: the verdict of the first fix run's admission, or the gate's reviewer before any fix run. The gate counts one required run for each branch that has routed blocking code findings in that verdict. An advisory re-review adds no required run. Reason: a later review must not add a fix obligation after the gate passed its own check.
- A blocking code finding routes to the chain whose branch its `[<branch>] ` message tag names. Any other code finding routes to the first chain. Reason: the reviewer tags each finding with its branch, and an untagged finding keeps the one-run route of an unplanned gate.
- The fix run is a fresh `kind: worker`. It replaces its chain target: `chief_delegate (replaces: <chain target>, kind: worker)`. `chief_delegate` admits it only when `gateDecision` lists its branch, and only once per branch, unless it replaces a fix run that never reported. The admission requires the explicit `kind`, and `replaces:` without `kind` is refused. Reason: the kind decides the lane, and an implicit kind can start the wrong row.
- The fix run reuses its chain target's environment, branch and pull request. Reason: the fix commit goes on the branch that the gate reviewed.
- The chain target is not superseded. It stays live and completes with the gate. Reason: the open-gate guard, the gate line and the chat fix order read the target row.
- The gate passes only when every required fix run exists and is ready or complete. Reason: a fix run on another branch can still hold a finding, and a missing run leaves that finding without a fix.
- A fix run that never reported does not hold its slot. Its replacement takes the slot with `kind: worker`. The stopped run completes as superseded. A run that reported keeps its slot. Reason: a stopped run that held the one slot stranded the gate.
- A second fix run on a branch is refused, except as the replacement of a fix run that never reported, or as a docs repair. Its text reads: `The gate already had its fix run (F): escalate to the user.`
- The fix run brief names the gate's reviewer verdict file and the findings routed to its branch, even when the reviewer row is complete. It names no finding of another branch. Reason: the fix run needs the same evidence as the gate, for its own branch only.
- The fix run never changes `docs/`. Reason: only a Spec Writer changes docs.
- The fix run writes and runs the tests that its fix needs. It reports ready only when every test command, lint, build and the Verify command exited 0, each listed with its exit status. Reason: the gate passes on this report, and no other role runs the tests.
- A blocked fix run gives `escalate`, for any blocker. The next action tells Chief to answer the blocker with `chief_continue`, or to escalate. A failed fix run gives `escalate`. Reason: a chain has one fix run, so no second repair row exists for it.

### Docs Repair

A docs repair is a `kind: spec-writer` delegation that replaces a row of an unplanned gate. A Spec Writer fixes the docs findings. The docs repair is the one exception to the one-fix-run rule. The decision note [Spec Writer may repair docs on an unplanned gate](../decisions/2026-11-25-spec-writer-docs-repair-exception.md) records the trade-off.

- `chief_delegate (replaces: <repair row>, kind: spec-writer)` admits a docs repair only when the gate is unplanned, `gateDecision` is `docsRepair`, and `replaces:` names that exact row. Reason: the decision names the row that the repair replaces.
- A gate that passes on code findings, or that is not `docsRepair`, refuses a docs repair. Reason: the repair exception covers docs findings only.
- On a planned gate, the repair row is the gate's first Spec Writer target. Reason: the planned side lane keeps its own writer.
- On an unplanned gate, the repair row is the repair tip, else the ready fix run, else the first Spec Writer target, else the first target. Reason: the row keeps the checkout and branch that the gate reviewed. An earlier repair stays live on the branch, so the newest live repair is the row.
- A gate target that is a Spec Writer never replaces a live repair or a ready fix run. Reason: the repair tip and the fix run hold the branch that the gate reviewed.
- A complete fix run with no repair tip gives `escalate`, not `docsRepair`. The text names the complete fix run. Reason: a complete fix run is settled evidence, not a carrier, so no call may name it.
- A second docs round, for example after the advisory re-review, replaces the current repair writer, which is the repair tip. Reason: the branch-holder check refuses a call that names a superseded row.
- A docs repair that replaces an earlier repair writer completes that writer as superseded. Reason: a replaced writer takes no further work.
- An unplanned gate's writers are every Spec Writer whose `replaces:` chain reaches a gate target or the fix run, including repairs of repairs (`gateOf` in src/runtime/nextAction.ts). Reason: otherwise a repair of a repair could never settle the docs.
- The chain of a writer stops at the first row that a newer gate names. A writer behind that row is not a writer of the older gate. Reason: otherwise a closed gate would wait on a newer gate's repair. The pass line uses the same membership.
- A docs repair that replaces the fix run completes that run as superseded. Reason: a replaced run takes no further work.
- A docs repair that replaces a gate target never completes that target. The target completes only through `chief_complete` after the gate passes.
- A busy branch holder still blocks a docs repair. A holder counts as busy on its live BB thread, not on its managed row. A ready row whose live thread is active still blocks it. Idle gate targets and an idle fix run do not block it. Reason: a row can be ready while its thread writes, and an idle row writes nothing.
- A blocked docs repair gives `escalate` with its in-place route (`chief_continue`), not `wait`. Reason: the blocked repair already reported, so waiting would wait for a report it sent.
- A failed docs repair gives `escalate` with its `chief_continue` route, not `wait`. Reason: a failed repair never reports, so waiting would stall.
- A docs repair reuses the checkout of the row that it replaces. Reason: the repair writes docs on the branch that the gate reviewed.
- `kind: worker`, or no kind, replacing a ready fix run stays refused. Reason: the docs repair is the only second route, and it writes docs only.
- A planned gate keeps `escalate` when it has docs findings and no side-lane Spec Writer. Reason: a planned gate has its own writer lane, and its docs route stays as before.

### Chat Fix

A change that the owner asks for after completion gets a chat fix. It gets no review.

- A chat fix is a fresh `kind: worker` that replaces a completed gate target or a completed fix run.
- A chat fix that replaces a fix run uses the originating gate's pinned target: its branch, pull request, plan chain and base. Reason: a gate actor has no wave, so the pinned target gives the chain and base.
- The plugin admits a chat fix only when the forge reports that row's pull request open and unmerged. The plugin reads the pull request from the row, else from the gate target. A merged, closed, missing or unknown answer refuses the call, and the refusal names the state and the recovery: start new work without `replaces:`, or retry when the forge answers. Reason: the fix pushes to the pull request branch, so a merged or closed pull request cannot take it.
- The chat fix runs with `fix_run='chat'`. It reuses that row's environment, and its brief tells it to fetch and fast-forward to the origin branch before it edits.
- The chat fix gets no old findings. Its mission is the chat request.
- The chat fix's docs check uses that pinned target's plan chain and pull request base. It accepts Spec Writer commits of that chain only. A later chat fix keeps the same target. Reason: a commit from an unrelated chain is not part of this pull request.
- A chat fix that opens its own gate (`chief_review` on the chat fix) gets the key `task:<chat fix id>`. Its `chief_complete` follows that gate and needs the gate to pass. Reason: without its own gate, the chat fix would complete with no review.
- A chat fix completes on its own green run only when the gate resolver finds no gate for it: a `ready` report and a passing `docsGate`. It stamps `cleanup_approved_at` when cleanup is active. Reason: the report is the worker's evidence, and the plugin reads no test field.
- A chat fix that joined an open chain gate completes only when that gate's decision is `pass`. Reason: the shared resolver must not let the chat fix skip a gate that waits or requests repairs.

## Contracts and Invariants

| Contract | Reason |
| --- | --- |
| A first gate review with no readable lens file gets the plain prompt and writes only `review-context.md`. | With no lens, the review is the plain review. |
| A replacement reviewer or an advisory re-review on an existing gate gets no helper file and no `## Review helpers` section. | Each relaunch re-spawned up to four helpers. |
| The reviewer prompt tells the reviewer to read the context file in full, and to open plan wave files and full reports only on demand. | The brief carries the contracts, criteria and report excerpts that a review needs. |
| Each target has at most two report excerpts, each at most 1,500 characters. A missing section renders nothing. | Excerpts keep the evidence without re-sending whole reports. |
| A wave without stored criteria is named in the prompt. | Plans stored before criteria existed have no criteria key. |
| The verdict is `request_changes` if and only if a retained finding is blocking. | `checkReport` refuses any other report. |
| The reviewer never drops a blocking finding to fit the cap, and never merges findings across targets. | Each branch owns its findings. |
| A failed write of `review-context.md` or a helper file never throws and never undoes the launch. | The reviewer gets the context inline, or reviews the lens itself. |
| The result has a `Lenses:` line if and only if the prompt has a `## Review helpers` section. | The result format follows the prompt that the reviewer got. |
| A helper in `error` status, or with a result that breaks the finding limits, fails its lens. | Report intake rejects an invalid finding, so the reviewer covers that lens itself. |
| The code reads the forge head one time for each distinct pull request in a review start. | All targets of one pull request must share one pinned commit. |
| `review-context.md` is written before the launch. | A launched reviewer never names a file that does not exist. |
| `changed` equals the set of `git diff --name-only -z --no-renames <merge-base> <sha>`. A failed lookup gives `null`, never `[]`. | The conditional blocks need a complete path list, binary and mode-only paths included. |
| `docsHistory` is true when some non-merge commit in `<merge-base>..<sha>` touches docs/, a reverted change included. A failed lookup gives `null`, never `false`. | The ownership rule is per commit. |
| Unknown paths or unknown docs history keep `## Docs ownership`. | A failed lookup never removes a rule. |
| One writable owner holds each fix chain at a time: its chain target, then its fix run. A docs repair runs only while the fix run is not busy. | Two writers on one checkout can overwrite each other's commits. |
| A fix run's brief names only findings routed to its branch. A fix run never names a finding of another branch. | Each branch's run fixes its own findings. |
| `fix` lists a branch only when it has routed findings and no live fix run. | Each branch has at most one live fix run. |
| For an unplanned worker, `chief_review` and `chief_complete` resolve the same gate. A row never gets "has no review gate" while `chief_review` claims a gate for it. | One gate answers each row, so Chief gets one next call. |
| `chief_review` never says that a reviewer runs when that reviewer is not busy. It returns the gate's next call. | A reply with no next step stalls the review. |
| `chief_review` starts at most one reviewer for the same state. | A repeated call never starts a second reviewer. |
| A closed gate is never reused by a later worker of its chain. A new gate with key `task:<worker id>` opens instead. | The closed gate keeps its targets and verdicts. |
| Planned gates keep the key `plan:<planner id>`, and their docs findings with no side-lane Spec Writer give `escalate`. | Only unplanned gates get the new routes. |
| `kind: worker`, or no kind, replacing a ready fix run is refused. Only a `kind: spec-writer` docs repair on an unplanned gate is admitted. | One fix run per fix chain, and docs writers only for the second route. |
| A docs repair never completes a gate target. | The target completes only with its gate. |
| A completed worker of a closed gate gets a refusal, and no re-pin or launch runs. | The closed gate keeps its verdicts. |
| A chat fix that joined an open chain gate completes only when that gate passes. | The chat fix must not bypass the gate. |
| A reviewer that ends without `chief_report` gets the no-report recovery in the `chief_review` reply. | An ended turn never sends the report it owes. |
| Every final finding of a report meets the intake limits after the branch prefix. The reviewer shortens an over-long message or fix and keeps its problem, target and severity. | Report intake refuses the whole report when one finding is over a limit. |
| A docs repair is admitted only for the exact row of a `docsRepair` decision, with no busy holder. | A code-only pass and a busy branch both need no repair. |
| A blocked docs repair gets `escalate` with its in-place `chief_continue` route. | The blocked repair already reported, so waiting stalls. |
| A failed docs repair gets `escalate` with its `chief_continue` route. | A failed repair never reports, so waiting stalls. |
| A complete fix run with no repair tip gives `escalate`, never a `docsRepair` that names it. | A complete fix run is settled evidence, not a carrier. |
| An unplanned gate's writers stop at the first row that a newer gate names. | A closed gate never waits on a newer gate's repair. |

## Formal model

The review gate is modelled in [quint/chief.qnt](../../quint/chief.qnt). The gate decision is also a pure function in [quint/reviewGate.qnt](../../quint/reviewGate.qnt), and its tests check the table above.

`npm test` (`test/quintModel.test.ts`) does three things:

1. It typechecks both files and runs their tests.
2. It simulates `quint/chief.qnt` with seed 1, 70 samples and 30 steps.
3. It checks `invariant` in every simulated step.

The simulation finds counterexamples only. It proves no rule.

The decision function in [quint/reviewGate.qnt](../../quint/reviewGate.qnt) has the reason `DocsFailed`. A failed current repair gives `Escalate(DocsFailed)`, as decision row 11 states. `docsRowsTest` asserts this result.

The gate invariants in `invariant` are:

- `oneCountedFixRunPerBranch`: each branch has at most one counted fix run. Only a branch that the original verdict owes needs one.
- `passImpliesRequiredFixRunsDone`: a gate pass needs each required fix run ready or complete.
- `rereviewAddsNoObligation`: an advisory re-review adds no required fix branch.
- `reviewOnlyAfterAllReady`: the gate opens only after every wave and Spec Writer settles.
- `gatePassOnlyOnPass`: a gate pass completion needs the decision `pass`.
- `chainTargetNotSupersededByFix`: a fix run does not complete its chain target.

`npm test` does not check `allFixedImpliesPass`, which is not in `invariant`. It does not check the temporal property `delegatedSettles`, which only `quint verify` checks, locally.

A change to the gate rules in `src/review/reviewStart.ts`, `src/plan/planProgress.ts`, `src/runtime/delegation.ts` or `src/runtime/completion.ts` updates the model in the same pull request.

Open findings. The spec and the code disagree, or the spec is silent. The owner decides each one:

- F11: Unverified. The first-fix timestamp moves when a never-reported fix run is replaced. The rule says the original verdict is the first fix run's admission.

## Related Decisions

- [Refund pool picks with credit](../decisions/2026-12-08-pool-refund-with-credit.md)
- [Evidence lens picks and lens-only helpers](../decisions/2026-12-03-evidence-lens-picks-lens-only-helpers.md)
- [Review lens helpers replace pr-agent](../decisions/2026-12-02-review-lens-helpers.md)
- [One fix run per gate](../decisions/2026-11-18-single-review-gate.md) (amended by [one fix run per chain](../decisions/2026-12-16-one-fix-run-per-chain.md))
- [One fix run per independent chain branch](../decisions/2026-12-16-one-fix-run-per-chain.md)
- [Spec Writer may repair docs on an unplanned gate](../decisions/2026-11-25-spec-writer-docs-repair-exception.md)
- [Quint model checks run in npm test](../decisions/2026-12-19-quint-model-in-npm-test.md)
