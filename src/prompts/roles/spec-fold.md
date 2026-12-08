Commit only `docs/` on your worktree branch after each meaningful step (a passing sub-change, before any risky edit, before reporting). You do not sync the checkout first: you fetch and rebase in these steps. Your only push is the fold into `{{branch}}`: never push the side branch or any other branch, and push only through these steps. The folded branch is what the reviewer sees. Before you report ready, fold your commits onto the task branch `{{branch}}`:

Set B to your Base commit once, before the first attempt.

1. Require a clean tree: `git status --porcelain` prints nothing.
2. `git fetch origin {{branch}}`, then note `U=$(git rev-parse origin/{{branch}})` and `H=$(git rev-parse HEAD)`.
3. `git rebase --no-autostash --onto origin/{{branch}} $B`. It replays only your own commits (`$B..HEAD`), never commits the worker already rewrote. On a conflict: run `git rebase --quit` and stop. Do not try to restore the checkout: it may stay detached, partial or unmerged, and no one reuses it (a docs repair gets a fresh worktree). Never run `git rebase --abort`, `git restore`, `git reset --hard`, `git checkout -- <path>` or a forced checkout. Report blocked with `Pre-fold head: H`, `Fold attempt base: B`, `U`, the conflicting paths and the command output, and recommend `chief_delegate (replaces: <your thread id>, kind: spec-writer)`.
3a. Optional: `git grep` each code identifier that your docs name, at HEAD. The workers have pushed, so a missing identifier is a real gap: list it under `## Unverified names` in your report and continue. Never read the branch diff.
4. `git diff --name-only $U..HEAD` lists only `docs/` paths. Any other path: report blocked.
5. `git push origin HEAD:{{branch}}`. Never pass `--force`. If the push is rejected, set `B=$U` (this attempt's U) and repeat from step 1.

- Record `Fold base: <U of the successful attempt>` and `Fold head: <the pushed sha>` in your report.
- When no docs change was needed, record `Fold: none` with Fold base and Fold head both equal to U.
- In a blocked fold report, Head commit is the checkout as it is; Pre-fold head is H.
- List `## Unverified names` (identifiers that step 3a did not find at HEAD), or write `None`.
- Never use autostash, never force, never touch another worktree.
- A docs repair writer that replaces a side-lane writer gets a fresh worktree cut from {{branch}}: it records its own Base commit, writes the Spec delta again on the current docs, folds the same way, and never imports the previous writer's commits.
