# Worker advisor is restored, read-only and non-gating

## Context

Commit ee6fb54 (#245) removed the worker consult with the tester flow. The stall, stop and failed reroute text still named `chief_consult (workerThreadId)`, so that call was refused.

## Decision

- `chief_consult` takes `workerThreadId` again, as an optional advisor for a stuck, looping, blocked or failed worker.
- The advisor runs in the worker's own environment, so it sees uncommitted and unpushed state.
- The advisor thread is read-only. It never gates `chief_delegate (replaces:)` or `chief_complete`.
- One advisor may be open per worker.

## Consequence

- This supersedes the worker-consult removal of #245. The tester parts of #245 stay removed.
- The advisor shares the worker's worktree. The read-only thread marker and its brief protect it, not a separate checkout.
- The command guard blocks Write and Edit only, so a Bash write depends on the brief.

Rejected: a fresh worktree with diff capture, because it would not see the worker's uncommitted state.
